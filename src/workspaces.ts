import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { lstat, mkdir, readFile, readlink, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { promisify } from "node:util";
import { and, desc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { db } from "./db.ts";
import { recordEvent, type EventReferences } from "./events.ts";
import { changedPaths, commitOf, git, headOf, hasPendingMerge, identity, isAncestor, mergeHeadOf } from "./git.ts";
import { botSlug } from "./identity.ts";
import { logger, withOperation } from "./logging.ts";
import { runs, subjects, workspaces, type Run, type Workspace } from "./schema.ts";
import { errorMessage, ifMissing, UnpublishedWorkspaceError, WorkflowPushRejected } from "./errors.ts";
import { SecretLeakError } from "./results.ts";
import { containsSecret } from "./secrets.ts";
import { sandboxCommand, sandboxHome, workspaceRoot } from "./sandbox.ts";

const executeFile = promisify(execFile);

export function getWorkspace(workspaceId: string) {
  return db.select().from(workspaces).where(eq(workspaces.id, workspaceId)).get();
}

const pinRef = (workspaceId: string) => `refs/scrat/workspaces/${workspaceId}`;

export async function pinWorkspaceBase(workspace: Workspace, sha: string) {
  await git(workspace.repositoryPath, ["update-ref", pinRef(workspace.id), sha]);
}

export async function validateWorkspace(workspace: Workspace) {
  if (!(await lstat(workspace.path)).isDirectory()) throw new Error("Workspace path is not its original directory");
  const path = await realpath(workspace.path);
  const top = await git(path, ["rev-parse", "--show-toplevel"]);
  const common = await git(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const branch = await git(path, ["symbolic-ref", "--short", "HEAD"]);
  if (!(await lstat(resolve(path, ".git"))).isDirectory() || path !== top || await realpath(common) !== resolve(path, ".git") || branch !== workspace.branch) throw new Error("Workspace Git identity changed");
}

export async function workspaceMatchesCommit({ path }: Workspace, commitSha: string) {
  return await headOf(path) === commitSha && !await hasPendingMerge(path)
    && !await git(path, ["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"]);
}

const sweepGitLocks = `const fs = require("node:fs");
const entry = (path) => { try { return fs.lstatSync(path); } catch (error) { if (error.code === "ENOENT") return undefined; throw error; } };
const removed = [];
if (entry(".git")?.isDirectory()) for (const name of fs.readdirSync(".git")) {
  if (!/^(?:index|scrat-self-review-index-[0-9a-f-]+)\\.lock$/.test(name) || !entry(".git/" + name)?.isFile()) continue;
  try { fs.unlinkSync(".git/" + name); removed.push(name); } catch (error) { if (error.code !== "ENOENT") throw error; }
}
process.stdout.write(JSON.stringify(removed));`;

export async function clearStaleGitLocks(workspacePath: string) {
  const command = sandboxCommand(workspacePath, process.execPath, ["-e", sweepGitLocks], {});
  const { stdout } = await executeFile(command.file, command.args, { cwd: workspacePath, env: command.env });
  for (const name of JSON.parse(stdout) as string[]) logger.warn({ event: "workspace.stale_git_lock_removed", path: resolve(workspacePath, ".git", name) });
}

export async function stageTree(path: string) {
  await clearStaleGitLocks(path);
  await git(path, ["add", "--all"]);
  return git(path, ["write-tree"]);
}

export async function checkpointWorkspace(workspace: Workspace) {
  const treeSha = await stageTree(workspace.path);
  return {
    headSha: await headOf(workspace.path),
    treeSha,
    mergeHead: await mergeHeadOf(workspace.path),
  };
}

export async function checkpointMatches(workspace: Workspace, checkpoint: NonNullable<Run["agentCheckpoint"]>) {
  const headSha = await headOf(workspace.path);
  const mergeHead = await mergeHeadOf(workspace.path);
  const changed = await git(workspace.path, ["diff", "--name-only", "-z", checkpoint.treeSha, "--"]);
  const untracked = await git(workspace.path, ["ls-files", "--others", "--exclude-standard", "-z"]);
  return headSha === checkpoint.headSha && mergeHead === checkpoint.mergeHead && !changed && !untracked;
}

export async function assertNoCommittedSecrets(workspace: Workspace, base: string, tree: string) {
  const changed = await changedPaths(workspace.path, base, tree);
  for (const path of changed) {
    const file = resolve(workspace.path, path);
    const stats = await ifMissing(lstat(file), undefined);
    const content = stats?.isSymbolicLink() ? await readlink(file) : stats?.isFile() ? (await readFile(file)).toString("latin1") : "";
    if (containsSecret(content)) {
      throw new SecretLeakError(`Refusing to commit credential material in ${path}`);
    }
  }
}

export async function createWorkspace(
  { repositoryPath, baseRef, branch }: { repositoryPath: string; baseRef: string; branch?: string },
  references: EventReferences = {},
) {
  const workspaceId = randomUUID();
  branch ??= `${botSlug}/${workspaceId}`;
  let path = resolve(workspaceRoot(), workspaceId);
  return withOperation("workspace.create", {
    ...references, workspaceId, repositoryPath, path, branch, baseRef,
  }, async (operation) => {
    operation.stage("resolve_base");
    repositoryPath = await git(resolve(repositoryPath), ["rev-parse", "--show-toplevel"]);
    const baseSha = await git(repositoryPath, ["rev-parse", "--verify", "--end-of-options", `${baseRef}^{commit}`]);
    operation.stage("create_workspace");
    await mkdir(dirname(path), { recursive: true });
    path = resolve(await realpath(dirname(path)), workspaceId);
    await git(repositoryPath, ["clone", "--no-checkout", "--shared", "--", repositoryPath, path]);
    await git(path, ["checkout", "-B", branch, baseSha]);
    await writeFile(resolve(path, ".git/info/exclude"), "/.scrat/\n");
    await git(repositoryPath, ["update-ref", pinRef(workspaceId), baseSha]);
    operation.stage("persistence");
    const workspace = db.transaction((transaction) => {
      const created = transaction.insert(workspaces).values({
        id: workspaceId, repositoryPath, path, branch, baseRef, baseSha,
      }).returning().get()!;
      recordEvent({
        ...references,
        operationId: operation.operationId,
        type: "workspace.created",
        data: { workspaceId, repositoryPath, path, branch },
      }, transaction);
      return created;
    });
    operation.complete({ baseSha, path });
    return workspace;
  });
}

export function expectedBranchHead(workspace: Workspace, observedPrHead?: string) {
  // Older runs already have commit receipts, even before workspaces tracked their branch tip.
  return observedPrHead ?? workspace.pushedHeadSha ?? db.select({ publication: runs.publication }).from(runs)
    .where(and(eq(runs.workspaceId, workspace.id), sql`json_extract(${runs.publication}, '$.publishedCommitSha') is not null`))
    .orderBy(desc(runs.sequence)).limit(1).get()?.publication.publishedCommitSha;
}

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

function replacementWasPublished(transaction: Transaction, replacement: Workspace["replacement"]) {
  // Another base move can replace the replacement before anything is published.
  while (replacement) {
    const receipt = transaction.select({ id: runs.id }).from(runs).where(and(
      eq(runs.workspaceId, replacement.workspaceId), eq(runs.taskId, replacement.taskId),
      sql`json_extract(${runs.publication}, '$.status') = 'published'
        and json_extract(${runs.publication}, '$.publishedCommitSha') = json_extract(${runs.publication}, '$.commitSha')`,
    )).get();
    if (receipt) return true;
    replacement = transaction.select({ replacement: workspaces.replacement }).from(workspaces)
      .where(eq(workspaces.id, replacement.workspaceId)).get()?.replacement ?? null;
  }
  return false;
}

export function retainReplacedWorkspaces(taskId?: string) {
  db.transaction((transaction) => {
    const candidates = transaction.select().from(workspaces)
      .where(and(isNull(workspaces.removedAt), isNull(workspaces.retainedAt), isNotNull(workspaces.replacement),
        taskId ? sql`json_extract(${workspaces.replacement}, '$.taskId') = ${taskId}` : undefined)).all();
    for (const workspace of candidates) {
      const { id, path, replacement } = workspace;
      if (transaction.select({ id: subjects.id }).from(subjects).where(eq(subjects.workspaceId, id)).get()
        || transaction.select({ id: runs.id }).from(runs).where(and(eq(runs.workspaceId, id), isNull(runs.finishedAt))).get()
        || !replacementWasPublished(transaction, replacement)) continue;
      transaction.update(workspaces).set({ retainedAt: new Date().toISOString() }).where(eq(workspaces.id, id)).run();
      recordEvent({ taskId: replacement?.taskId, type: "workspace.retained",
        data: { workspaceId: id, path, reason: "Replacement publication confirmed" } }, transaction);
    }
  }, { behavior: "immediate" });
}

export function retainWorkspace(workspaceId: string, reason: string, references: EventReferences = {}) {
  db.transaction((transaction) => {
    const retained = transaction.update(workspaces).set({ retainedAt: new Date().toISOString() })
      .where(and(eq(workspaces.id, workspaceId), isNull(workspaces.removedAt), isNull(workspaces.retainedAt))).returning().get();
    if (retained) recordEvent({ ...references, type: "workspace.retained", data: { workspaceId, path: retained.path, reason } }, transaction);
  }, { behavior: "immediate" });
}

export async function stripWorkspaceCaches(workspaceId: string, workspacePath: string, options: { removeSandboxHome?: boolean } = {}) {
  const real = await ifMissing(realpath(workspacePath), workspacePath);
  if (real !== resolve(workspaceRoot(), workspaceId)) return;
  for (const dir of ["node_modules", ".pnpm-store"]) {
    const target = resolve(real, dir);
    const stats = await ifMissing(lstat(target), undefined);
    if (stats?.isDirectory() && !stats.isSymbolicLink()) await rm(target, { recursive: true, force: true }).catch(() => undefined);
  }
  const home = sandboxHome(workspaceId);
  const homeTarget = options.removeSandboxHome ? home : resolve(home, ".cache");
  const homeStats = await ifMissing(lstat(homeTarget), undefined);
  if (homeStats?.isDirectory() && !homeStats.isSymbolicLink()) await rm(homeTarget, { recursive: true, force: true }).catch(() => undefined);
}

export async function pruneIdleWorkspaceCaches(idleDays = 3) {
  const cutoff = new Date(Date.now() - idleDays * 24 * 60 * 60 * 1000).toISOString();
  const live = db.select().from(workspaces).where(isNull(workspaces.removedAt)).all();
  for (const workspace of live) {
    const active = db.select({ id: runs.id }).from(runs).where(and(eq(runs.workspaceId, workspace.id), isNull(runs.finishedAt))).get();
    if (active) continue;
    if (workspace.retainedAt) {
      await stripWorkspaceCaches(workspace.id, workspace.path, { removeSandboxHome: true });
      continue;
    }
    const latest = db.select({ finishedAt: runs.finishedAt }).from(runs)
      .where(and(eq(runs.workspaceId, workspace.id), isNotNull(runs.finishedAt)))
      .orderBy(desc(runs.finishedAt)).limit(1).get();
    const lastTouched = latest?.finishedAt ?? workspace.createdAt;
    if (lastTouched < cutoff) {
      await stripWorkspaceCaches(workspace.id, workspace.path, { removeSandboxHome: false });
    }
  }
}

export async function removeWorkspace(workspaceId: string, references: EventReferences = {}) {
  return withOperation("workspace.remove", { ...references, workspaceId }, async (operation) => {
    operation.stage("lookup");
    const workspace = getWorkspace(workspaceId);
    if (!workspace) throw new Error(`Workspace not found: ${workspaceId}`);
    if (workspace.removedAt) {
      operation.complete({ alreadyRemoved: true });
      return workspace;
    }
    const { repositoryPath, branch } = workspace;
    if (workspace.replacement || workspace.retainedAt) {
      operation.complete({ retained: true, path: workspace.path });
      return workspace;
    }
    const path = await ifMissing(realpath(workspace.path), workspace.path);
    operation.stage("remove_workspace");
    const present = await ifMissing(lstat(path).then(() => true), false);
    if (present) {
      if (path !== resolve(workspaceRoot(), workspace.id)) throw new Error("Refusing cleanup outside the owned workspace root");
      await validateWorkspace(workspace);
      const head = await headOf(path);
      const published = db.select().from(runs).where(eq(runs.workspaceId, workspace.id)).all()
        .some((run) => run.publication.publishedCommitSha === head);
      if (head !== workspace.baseSha && !published) throw new UnpublishedWorkspaceError();
      await rm(path, { recursive: true });
      const home = sandboxHome(workspace.id);
      const stats = await ifMissing(lstat(home), undefined);
      if (stats?.isDirectory() && !stats.isSymbolicLink()) await rm(home, { recursive: true });
    }
    operation.stage("unpin");
    await git(repositoryPath, ["update-ref", "-d", pinRef(workspaceId)]);
    operation.stage("persistence");
    const removed = db.transaction((transaction) => {
      const updated = transaction.update(workspaces).set({ path, removedAt: new Date().toISOString() })
        .where(eq(workspaces.id, workspaceId)).returning().get()!;
      recordEvent({
        ...references,
        operationId: operation.operationId,
        type: "workspace.removed",
        data: { workspaceId, repositoryPath, path, branch },
      }, transaction);
      return updated;
    });
    operation.complete();
    return removed;
  });
}

export async function commitWorkspace(workspace: Workspace, message: string, author: { name: string; email: string }, references: EventReferences = {}) {
  await clearStaleGitLocks(workspace.path);
  await git(workspace.path, ["add", "--all"]);
  const staged = await git(workspace.path, ["diff", "--cached", "--name-only"]);
  const merging = await hasPendingMerge(workspace.path);
  if (staged || merging) {
    await git(workspace.path, [...identity(author), "commit", ...merging ? ["--no-edit", "--cleanup=strip"] : ["-m", message]]);
    const commitSha = await headOf(workspace.path);
    recordEvent({ ...references, type: "workspace.committed", data: { workspaceId: workspace.id, commitSha } });
    return commitSha;
  }
  return headOf(workspace.path);
}

export async function importWorkspaceCommit(workspace: Workspace, commitSha: string) {
  if (await commitOf(workspace.repositoryPath, commitSha)) return;
  const bundle = resolve(workspace.path, ".scrat/publish.bundle");
  const directory = dirname(bundle);
  const existing = await ifMissing(lstat(directory), undefined);
  if (existing && (!existing.isDirectory() || existing.isSymbolicLink())) throw new Error("Publication directory is not an owned directory");
  if (!existing) await mkdir(directory);
  const tip = `refs/heads/${workspace.branch}`;
  const prerequisite = await commitOf(workspace.repositoryPath, pinRef(workspace.id)) ?? workspace.baseSha;
  try {
    await git(workspace.path, ["bundle", "create", bundle, `${prerequisite}..${tip}`]);
    await git(workspace.repositoryPath, ["bundle", "verify", bundle]);
  } catch {
    await rm(bundle, { force: true });
    await git(workspace.path, ["bundle", "create", bundle, tip]);
  }
  if (!(await lstat(bundle)).isFile() || await realpath(bundle) !== bundle) throw new Error("Publication bundle is not an owned regular file");
  await git(workspace.repositoryPath, ["fetch", "--no-tags", "--", bundle, tip]);
}

export async function pushWorkspace(workspace: Workspace, remote: string, commitSha: string, expected: string | undefined, env: NodeJS.ProcessEnv, references: EventReferences = {}) {
  await importWorkspaceCommit(workspace, commitSha);
  if (expected && !await isAncestor(workspace.repositoryPath, expected, commitSha)) throw new Error("Refusing to rewrite remote branch history");
  await pinWorkspaceBase(workspace, commitSha);
  const ref = `refs/heads/${workspace.branch}`;
  // The ancestry check forbids a force-update. The lease also refuses a concurrent rewind, creation, or deletion.
  try { await git(workspace.repositoryPath, ["push", `--force-with-lease=${ref}:${expected ?? ""}`, "--", remote, `${commitSha}:${ref}`], env); }
  catch (error) {
    if (/refusing to allow .* to create or update workflow .* without [`']workflows?[`'] (?:permission|scope)/i.test(errorMessage(error))) throw new WorkflowPushRejected(error);
    throw error;
  }
  recordEvent({ ...references, type: "workspace.pushed", data: { workspaceId: workspace.id, commitSha } });
  return commitSha;
}
