import { randomUUID } from "node:crypto";
import { copyFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { and, eq, isNull } from "drizzle-orm";
import type { Logger } from "pino";
import { contextDirOf, evaluateContext, readDiffScope } from "./agent-input.ts";
import { config } from "./config.ts";
import { distillCommandOutput, persistCommandArtifact, readHeadAndTail, stripAnsi, utf8TailSlice } from "./d1.ts";
import type { Action } from "./manifests.ts";
import { botName } from "./identity.ts";
import { runCommands, withValidationSlot } from "./commands.ts";
import { createRunDatabase, removeRunDatabase } from "./databases.ts";
import { db } from "./db.ts";
import { CompetingImplementation, describeError, type ErrorDetails, errorExitCode, ifMissing, redactSecrets, SupersededError } from "./errors.ts";
import { recordEvent } from "./events.ts";
import { bestEffort } from "./logging.ts";
import { conventionalTitle, git, headOf, hasPendingMerge, isAncestor, mergeBase, prepareTarget, remoteBranchHead, shortSha } from "./git.ts";
import { freshness, savedEvaluation } from "./freshness.ts";
import { executePi } from "./pi.ts";
import { remoteUrl } from "./repository.ts";
import { getRun, inferenceRunOf, latestSessionRun, updateRun } from "./run-history.ts";
import { assertComplete, type AgentResult, CheckFailure, hasValidationCheckpoint, InterruptedError, SecretLeakError } from "./results.ts";
import { workflowOf } from "./workflow-registry.ts";
import { activeSelfReview, type SelfReviewCritic } from "./workflows.ts";
import { type Run, subjects, workspaces, type Workspace } from "./schema.ts";
import { childEnvironment } from "./secrets.ts";
import { assertCurrentImplementation } from "./tasks.ts";
import { assertNoCommittedSecrets, checkpointMatches, checkpointWorkspace, clearStaleGitLocks, commitWorkspace, createWorkspace, expectedBranchHead, getWorkspace, pinWorkspaceBase, removeWorkspace, stageTree, validateWorkspace, workspaceMatchesCommit } from "./workspaces.ts";
import { botAuthor, type Ctx, type DatabaseConfig, type Environment, itemRevisions, type Observed, prepareInputsSignature, prepareWorkspace, runAgent, stopBefore } from "./run-context.ts";

type Acceptance = NonNullable<Action["acceptance"]>;

async function asCheckFailure<T>(fn: () => Promise<T>) {
  try { return await fn(); }
  catch (error) {
    const code = errorExitCode(error);
    if (error instanceof Error && code !== undefined && code <= 128
      && !("signal" in error && error.signal) && !("killed" in error && error.killed)) {
      throw new CheckFailure(error.message, { cause: error });
    }
    throw error;
  }
}

async function validationMessage(error: CheckFailure, round: number, runId: string, contextDir?: string, signal?: AbortSignal, log?: Logger) {
  const { message, exitCode, stdout, evidence } = describeError(error.cause);
  const command = message.split("\n")[0].replace(/^Command failed: /, "");
  const full = evidence ? await readHeadAndTail(evidence, Math.min(config.harness.maxOutputBytes, config.harness.distillReadBytes)) : undefined;
  const cleaned = redactSecrets(stripAnsi(full?.text ?? stdout ?? "")).trim();
  const artifactPath = contextDir && cleaned ? join(contextDir, `validation-${runId.slice(0, 8)}-round-${round}.log`) : undefined;
  let output = "";
  if (cleaned) {
    let handled = false;
    if (config.d1.enabled && cleaned.length > config.d1.validation.minChars) {
      const distilled = await distillCommandOutput({
        rawOutput: cleaned, command,
        goal: `Exact failing tests, type/lint errors, file:line locations, and root cause of validation failure for \`${command}\``,
        artifactPath,
        sourceArtifactPath: full?.truncated ? evidence : undefined,
        partialSource: Boolean(full?.truncated),
        allowReadBypass: false,
        minChars: config.d1.validation.minChars,
        maxChars: config.d1.validation.maxOutputChars,
        signal, log,
      });
      if (distilled.filtered) {
        output = `\nOutput (d1 filtered):\n${distilled.text}\n`;
        handled = true;
      }
    }
    if (!handled) {
      const exceedsTail = Buffer.byteLength(cleaned, "utf8") > config.harness.commandOutputTailBytes;
      const persisted = artifactPath && exceedsTail
        ? await persistCommandArtifact(artifactPath, cleaned, full?.truncated ? evidence : undefined, undefined, Boolean(full?.truncated))
        : { savedPath: undefined, isPartial: Boolean(full?.truncated) };
      const { savedPath, isPartial } = persisted;
      const logLabel = isPartial ? "Partial validation log" : "Full validation log";
      const tail = exceedsTail
        ? `${utf8TailSlice(cleaned, config.harness.commandOutputTailBytes)}${savedPath ? `\n\n[${logLabel}: ${savedPath}]` : ""}`
        : cleaned;
      output = `\nOutput (tail):\n${tail}\n`;
    }
  }
  return `${botName}'s validation failed after your changes (round ${round} of ${config.harness.corrections.validation}).\n\nCommand: ${command}\nExit code: ${exitCode ?? "unknown"}\n${output}\nFix only what is reported. ${botName} re-validates after your turn, so a full rerun of the failing check is not needed. Then end your turn with one or two sentences on what you changed to fix this (it is appended to your earlier handoff), and the usual SCRAT_STATUS footer (add SCRAT_READY if the change is still ready).`;
}

const unresolvedConflict = "PR still conflicts with its base branch after resolution";

async function checkWorkspace({ references, operation, stop }: Ctx, p: Pick<Change, "workspace" | "commandEnvironment" | "databaseConfig" | "preparedSignature">, saveCheckpoint?: (checkpoint: Awaited<ReturnType<typeof checkpointWorkspace>>) => void) {
  const { workspace, commandEnvironment, databaseConfig } = p;
  const currentSignature = p.preparedSignature ? await prepareInputsSignature(workspace.path) : undefined;
  const skipPrepare = Boolean(p.preparedSignature && currentSignature && currentSignature === p.preparedSignature);
  if (skipPrepare) operation.log.info({ event: "workspace.prepare_reused", workspaceId: workspace.id });
  else p.preparedSignature = undefined;
  await asCheckFailure(() => prepareWorkspace(workspace, commandEnvironment, references, databaseConfig, { skipPrepare }));
  if (!skipPrepare) p.preparedSignature = await prepareInputsSignature(workspace.path);
  const checkpoint = await checkpointWorkspace(workspace);
  saveCheckpoint?.(checkpoint);
  const validationTree = checkpoint.treeSha;
  stopBefore(stop, "validation commands");
  const commands = await asCheckFailure(() => withValidationSlot(() => runCommands(config.workspace.validate, workspace.path, commandEnvironment, references, "validate"), references, stop)
    .catch((error) => { throw stop?.aborted && error === stop.reason ? new InterruptedError("Worker is stopping; run left waiting for a validation slot") : error; }));
  if (await stageTree(workspace.path) !== validationTree) throw new Error("Validation changed the source tree; revalidate the resulting changes");
  return { commands, validationTree };
}

async function validateAndCommit(ctx: Ctx, p: Change, kind: Acceptance) {
  const { run, manifest, references } = ctx;
  const { workspace } = p;
  updateRun(run.id, { agentCheckpoint: await checkpointWorkspace(workspace) });
  const { commands, validationTree } = await checkWorkspace(ctx, p, (agentCheckpoint) => { updateRun(run.id, { agentCheckpoint }); });
  await assertNoCommittedSecrets(workspace, p.validationOnly ? run.headSha ?? p.mainSha : p.startHeadSha, validationTree);
  const message = manifest.commitPrefix ? `${manifest.commitPrefix}: ${p.title}` : conventionalTitle(p.title);
  const commitSha = await commitWorkspace(workspace, message, botAuthor(), references);
  if (await git(workspace.path, ["rev-parse", `${commitSha}^{tree}`]) !== validationTree) throw new Error("Committed tree differs from the validated tree; revalidation required");
  if (kind === "conflict_free") {
    const { conflicts } = await targetOf(p, commitSha);
    if (conflicts) throw new Error(unresolvedConflict);
  }
  const commentOnly = kind === "nonempty_diff" && !await git(workspace.path, ["diff", "--name-only", `${p.mainSha}...HEAD`]);
  updateRun(run.id, { headSha: commitSha, publication: { status: "pending", commitSha, ...commentOnly && { commentOnly } }, verification: { headSha: commitSha, commands }, stage: "publishing" });
}

type Change = {
  workspace: Workspace; validationOnly: boolean; mergeInProgress: boolean; mainSha: string;
  preparedHead: string; startHeadSha: string; headSha: string; title: string; deferred: boolean;
  preparedSignature: string | undefined;
  target: Awaited<ReturnType<typeof prepareTarget>> | undefined;
  databaseConfig: DatabaseConfig | null | undefined;
  database: Awaited<ReturnType<typeof createRunDatabase>> | undefined;
  environment: Environment; commandEnvironment: Environment;
  result: AgentResult | null; validated: boolean; validationFailure: ErrorDetails | undefined;
  agentInput: { contextDir: string; revisions: Record<string, string>; files?: Record<string, string> } | undefined;
};

async function targetOf(p: Change, headSha = p.headSha) {
  if (p.target?.headSha !== headSha || p.target.mainSha !== p.mainSha) p.target = await prepareTarget(p.workspace.path, p.mainSha, headSha);
  return p.target;
}

function restartDeferredChange({ run, operation }: Ctx, reason: string) {
  const reset = {
    stage: "preparing" as const, inferenceFromRunId: null, context: null, result: null,
    mainSha: null, headSha: null, agentCheckpoint: null, verification: null,
    piSessionId: null, piSessionFile: null, publication: { status: "pending" as const },
  };
  updateRun(run.id, reset);
  Object.assign(run, reset);
  operation.log.info({ event: "run.deferred_snapshot_stale", reason }, "Repairing retained work against the current issue");
}

export async function restartStaleDeferredPublication(ctx: Ctx, { github, item, observation, mainSha }: Observed) {
  const { run } = ctx;
  if (run.stage !== "publishing" || run.publication.pullRequestNumber) return;
  const workspace = item.workspaceId === run.workspaceId && run.workspaceId ? getWorkspace(run.workspaceId) : undefined;
  if (!workspace || workspace.removedAt || workspace.retainedAt) throw new Error("Publication workspace is no longer attached to this issue");
  await validateWorkspace(workspace);
  const { commitSha } = run.publication;
  if ((await freshness(savedEvaluation(run), { ...observation, mainSha }, "exact")).kind === "stale"
    || !commitSha || !await workspaceMatchesCommit(workspace, commitSha)) {
    // Reconcile an ambiguous push before discarding the only snapshot that identifies its validated commit.
    if (!run.publication.commentOnly && commitSha && run.verification?.headSha === commitSha) {
      const expected = expectedBranchHead(workspace, run.context?.headSha);
      const actual = await remoteBranchHead(workspace.repositoryPath, remoteUrl(github.repository), workspace.branch, await github.getGitEnvironment());
      if (actual !== expected) {
        if (actual !== commitSha) throw new Error("Remote branch changed before deferred repair; original work was retained");
        db.update(workspaces).set({ pushedHeadSha: commitSha }).where(eq(workspaces.id, workspace.id)).run();
      }
    }
    restartDeferredChange(ctx, "Publication snapshot changed");
  }
}

async function acquireChangeWorkspace(ctx: Ctx, observed: Observed, resumedDeferred: boolean) {
  const { repository, context, pullRequest, item, observation } = observed;
  const { run, references, repositoryPath } = ctx;
  let validationOnly = run.stage === "validating";
  const { mainSha, headSha: preparedHead } = await itemRevisions(observed);
  let workspace = item.workspaceId ? getWorkspace(item.workspaceId) : undefined;
  if (workspace?.removedAt) throw new Error(`Workspace was removed: ${workspace.id}`);
  if (workspace?.retainedAt) {
    if (run.retryOfRunId) throw new Error(`Workspace was retained: ${workspace.id}`);
    if (validationOnly) {
      if (!resumedDeferred) throw new Error("Validation checkpoint workspace was retained; use normal retry to repair");
      restartDeferredChange(ctx, "Validation checkpoint workspace was retained");
      validationOnly = false;
    }
    const detached = db.update(subjects).set({ workspaceId: null })
      .where(and(eq(subjects.id, item.id), eq(subjects.workspaceId, workspace.id))).returning({ id: subjects.id }).get();
    item.workspaceId = detached ? null : db.select({ workspaceId: subjects.workspaceId }).from(subjects).where(eq(subjects.id, item.id)).get()?.workspaceId ?? null;
    workspace = item.workspaceId ? getWorkspace(item.workspaceId) : undefined;
  }
  if (workspace) {
    await validateWorkspace(workspace);
    await clearStaleGitLocks(workspace.path);
    await git(workspace.path, ["fetch", "--no-tags", "--", `${repositoryPath}/.git`, preparedHead, mainSha]);
  }
  if (validationOnly) {
    if (!hasValidationCheckpoint(run)) throw new Error("No complete agent checkpoint to resume; use normal retry to repair");
    const problem = !workspace || workspace.id !== run.workspaceId ? "Validation checkpoint workspace is no longer attached to this item"
      : (await freshness(savedEvaluation(run), { ...observation, mainSha }, "exact")).kind === "stale"
        ? "Validation checkpoint context or base changed"
        : !await checkpointMatches(workspace, run.agentCheckpoint) ? "Validation checkpoint source changed" : undefined;
    if (problem) {
      if (!resumedDeferred) throw new Error(`${problem}; use normal retry to repair the current workspace`);
      restartDeferredChange(ctx, problem);
      validationOnly = false;
    }
  }
  if (!workspace) {
    if (pullRequest && pullRequest.head.repo?.full_name !== repository) {
      throw new Error("Cannot update a PR branch in a different repository");
    }
    workspace = await createWorkspace({ repositoryPath, baseRef: preparedHead, branch: pullRequest?.head.ref }, references);
    db.update(subjects).set({ workspaceId: workspace.id }).where(eq(subjects.id, item.id)).run();
  }
  let mergeInProgress = await hasPendingMerge(workspace.path);
  if (!validationOnly) {
    if (pullRequest) {
      const replaceStaleWorkspace = async (reason: string, cause?: unknown) => {
        const previous = workspace!;
        let fresh: Workspace;
        try {
          fresh = await createWorkspace({ repositoryPath, baseRef: preparedHead, branch: pullRequest.head.ref }, references);
        } catch (recoveryError) {
          if (cause && recoveryError instanceof Error && recoveryError.cause === undefined) recoveryError.cause = cause;
          throw recoveryError;
        }
        try {
          db.transaction((transaction) => {
            const retained = transaction.update(workspaces).set({ retainedAt: new Date().toISOString() })
              .where(and(eq(workspaces.id, previous.id), isNull(workspaces.removedAt), isNull(workspaces.retainedAt))).returning().get();
            transaction.update(subjects).set({ workspaceId: fresh.id }).where(eq(subjects.workspaceId, previous.id)).run();
            if (retained) recordEvent({ ...references, type: "workspace.retained",
              data: { workspaceId: previous.id, path: retained.path, reason } }, transaction);
          }, { behavior: "immediate" });
        } catch (error) {
          await bestEffort(ctx.operation.log, "run.cleanup_pending", { workspaceId: fresh.id }, () => removeWorkspace(fresh.id, references));
          throw error;
        }
        workspace = fresh;
        mergeInProgress = false;
      };
      const currentHead = await headOf(workspace.path);
      const remoteAheadOrDiverged = !run.retryOfRunId && !await isAncestor(workspace.path, preparedHead, currentHead);
      if (mergeInProgress) {
        if (remoteAheadOrDiverged) {
          await replaceStaleWorkspace("PR workspace diverged from remote head during pending merge");
        }
      } else if (remoteAheadOrDiverged && Boolean(await git(workspace.path, ["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"]))) {
        await replaceStaleWorkspace("PR workspace had uncommitted changes behind remote head");
      } else {
        try {
          await git(workspace.path, ["merge", "--ff-only", preparedHead]);
          await pinWorkspaceBase(workspace, preparedHead);
          if (await headOf(workspace.path) === preparedHead) {
            db.update(workspaces).set({ baseSha: preparedHead }).where(eq(workspaces.id, workspace.id)).run();
            workspace.baseSha = preparedHead;
          }
        } catch (error) {
          const diverged = remoteAheadOrDiverged && !await isAncestor(workspace.path, currentHead, preparedHead);
          if (!diverged) throw error;
          await replaceStaleWorkspace("PR workspace diverged from remote head", error);
        }
      }
    } else if (!mergeInProgress) {
      const current = workspace;
      await bestEffort(ctx.operation.log, "workspace.base_update_skipped", { workspaceId: current.id }, async () => {
        await git(current.path, ["merge", "--ff-only", preparedHead]);
        if (await headOf(current.path) === preparedHead) {
          await pinWorkspaceBase(current, preparedHead);
          db.update(workspaces).set({ baseSha: preparedHead }).where(eq(workspaces.id, current.id)).run();
        }
      });
    }
  }
  const startHeadSha = await headOf(workspace.path);
  return { workspace, validationOnly, mergeInProgress, mainSha, preparedHead, startHeadSha, title: context.item.title };
}

async function mergeBehindBase(p: Change, { observation, pullRequest }: Observed, fail?: unknown) {
  const { behind, conflicts } = await targetOf(p);
  if (!behind || conflicts) return false;
  await mergeBase(p.workspace.path, p.mainSha, `Merge ${observation.baseBranch} into ${pullRequest!.head.ref}`, botAuthor()).catch((error) => { throw fail ?? error; });
  p.headSha = await headOf(p.workspace.path);
  return true;
}

async function mergeBehind(ctx: Ctx, observed: Observed, p: Change, diffPaths: string[], acceptance: Acceptance) {
  const { run } = ctx;
  if (acceptance !== "conflict_free" || p.mergeInProgress || run.retryOfRunId) return false;
  if (!await mergeBehindBase(p, observed)) return false;
  const { baseBranch } = observed.observation;
  p.result = { text: `Merged ${baseBranch} (${shortSha(p.mainSha)}) into this branch; no conflicts`, ready: false, paths: [...new Set(diffPaths)], outcome: "complete" };
  updateRun(run.id, { result: p.result, stage: "validating" });
  try {
    await validateAndCommit(ctx, p, acceptance);
    p.validated = true;
  } catch (error) {
    if (!(error instanceof CheckFailure) && !(error instanceof Error && error.message === unresolvedConflict)) throw error;
    p.validationFailure = describeError(error instanceof CheckFailure ? error.cause : error);
  }
  return true;
}

async function prepareChangeCommands({ references }: Ctx, observed: Observed, p: Change) {
  if (p.deferred) return false;
  let merged = false;
  try {
    await prepareWorkspace(p.workspace, p.commandEnvironment, references, p.databaseConfig);
  } catch (error) {
    if (!observed.pullRequest || !await mergeBehindBase(p, observed, error)) throw error;
    await prepareWorkspace(p.workspace, p.commandEnvironment, references, p.databaseConfig);
    merged = true;
  }
  p.preparedSignature = await prepareInputsSignature(p.workspace.path);
  return merged;
}

async function correctionRound({ run, operation, manifest, stop }: Ctx, p: Change, result: AgentResult, round: number, error: CheckFailure) {
  const sessionFile = getRun(run.id)!.piSessionFile ?? undefined;
  if (!sessionFile || round > config.harness.corrections.validation) throw error.cause;
  operation.log.warn({ event: "pi.validation_retry", round });
  updateRun(run.id, { stage: "agent" });
  const followUp = await executePi({ run, cwd: p.workspace.path, tools: manifest.tools, scoped: manifest, log: operation.log, environment: p.environment, ...p.agentInput, stop }, { context: "", sessionFile, followUp: await validationMessage(error, round, run.id, p.agentInput?.contextDir, stop, operation.log) });
  const corrected = { ...followUp, text: `${result.text}\n\n**Validation correction ${round}:** ${followUp.text}`, paths: [...new Set([...result.paths, ...followUp.paths])] };
  assertComplete(corrected, manifest.acceptDecision);
  updateRun(run.id, { result: corrected, stage: "validating" });
  return corrected;
}

const selfReviewSkill = fileURLToPath(new URL("../workflows/address_review/SELF_REVIEW.md", import.meta.url));

async function hasCandidateChanges({ workspace, startHeadSha }: Change) {
  return await headOf(workspace.path) !== startHeadSha || Boolean(await git(workspace.path, ["status", "--porcelain"]));
}

async function candidateCommit({ workspace, startHeadSha }: Change) {
  const gitDir = join(workspace.path, ".git");
  const index = join(gitDir, `scrat-self-review-index-${randomUUID()}`);
  const env = { ...childEnvironment(), GIT_INDEX_FILE: index };
  try {
    if (!await ifMissing(copyFile(join(gitDir, "index"), index).then(() => true), false)) await git(workspace.path, ["read-tree", "HEAD"], env);
    await git(workspace.path, ["add", "--all"], env);
    const tree = await git(workspace.path, ["write-tree"], env);
    await assertNoCommittedSecrets(workspace, startHeadSha, tree);
    const { name, email } = botAuthor();
    return await git(workspace.path, ["-c", `user.name=${name}`, "-c", `user.email=${email}`, "commit-tree", tree, "-p", "HEAD", "-m", "Self-review candidate"]);
  } finally {
    await Promise.all([rm(index, { force: true }), rm(`${index}.lock`, { force: true })]);
  }
}

async function critique({ run, task, operation, stop }: Ctx, p: Change, item: NonNullable<Run["context"]>["item"], diffBaseSha: string, critic: SelfReviewCritic, round: number) {
  const { workspace, mainSha, startHeadSha, agentInput } = p;
  const { contextDir, files = {} } = agentInput!;
  const head = await candidateCommit(p);
  const repair = join(contextDir, `self-review-${round}-repair.md`);
  await writeFile(repair, redactSecrets(p.result!.text));
  const context = JSON.stringify({
    action: task.action,
    selfReview: { round, maxRounds: critic.maxRounds },
    item,
    workspace: { path: workspace.path, branch: workspace.branch, mainSha, headSha: head },
    diffBaseSha, previous: { headSha: startHeadSha },
    files: { ...files, repair },
  }, null, 2);
  const { provider, model, thinkingLevel } = critic;
  return executePi({
    run: { ...run, skill: selfReviewSkill, provider, model, thinkingLevel }, cwd: workspace.path, tools: ["read", "grep", "find", "ls", "git", "read_base"], scoped: { mode: "review" },
    contextDir, baseSha: diffBaseSha, revisions: { head, base: diffBaseSha, main: mainSha, previousHead: startHeadSha }, log: operation.log, stop,
  }, { context, selfReview: true, onSession: ({ piSessionId }) => operation.log.info({ event: "self_review.started", round, piSessionId }) });
}

function selfReviewMessage(findings: string, round: number, maxRounds: number) {
  return `${botName}'s pre-push self-review (round ${round} of ${maxRounds}) found problems in your repair before it was validated and pushed:\n\n${findings}\n\nVerify each finding against current source. Fix the valid ones at their root cause, including sibling callers and parallel paths that share the same contract; reject any that are wrong or already handled, with a \`path:line\` reason. Then return your complete final reply again, updated for these changes (it replaces your earlier reply), with the usual SCRAT_STATUS footer.`;
}

async function selfReviewStage(ctx: Ctx, p: Change, item: NonNullable<Run["context"]>["item"], diffBaseSha: string) {
  const { run, task, operation, manifest, stop } = ctx;
  const critic = activeSelfReview(workflowOf(task.action));
  if (!critic) return;
  for (let round = 1; round <= critic.maxRounds; round++) {
    if (p.result?.outcome !== "complete" || !await hasCandidateChanges(p)) return;
    stopBefore(stop, "self-review");
    let verdict: AgentResult;
    try { verdict = await critique(ctx, p, item, diffBaseSha, critic, round); }
    catch (error) {
      if (stop?.aborted || error instanceof InterruptedError || error instanceof SupersededError || error instanceof SecretLeakError) throw error;
      operation.log.warn({ event: "self_review.skipped", round, err: error }, "Self-review failed; continuing to validation");
      return;
    }
    operation.log.info({ event: "self_review.verdict", round, verdict: verdict.selfReview ?? null, outcome: verdict.outcome });
    if (verdict.outcome !== "complete" || verdict.selfReview !== "revise") return;
    const sessionFile = getRun(run.id)!.piSessionFile ?? undefined;
    if (!sessionFile) return;
    operation.log.warn({ event: "pi.self_review_retry", round });
    updateRun(run.id, { stage: "agent" });
    const followUp = await executePi({ run, cwd: p.workspace.path, tools: manifest.tools, scoped: manifest, log: operation.log, environment: p.environment, ...p.agentInput, stop }, { context: "", sessionFile, followUp: selfReviewMessage(verdict.text, round, critic.maxRounds) });
    p.result = { ...followUp, paths: [...new Set([...p.result.paths, ...followUp.paths])] };
    updateRun(run.id, { result: p.result, stage: "validating" });
  }
}

async function validateStage(ctx: Ctx, p: Change, acceptance: Acceptance) {
  const { run } = ctx;
  const { workspace, validationOnly } = p;
  let { result } = p;
  if (!result) throw new Error("No saved agent result to validate");
  assertComplete(result, ctx.manifest.acceptDecision);
  const unchanged = (acceptance === "complete" || result.outcome === "needs_decision") && !p.validated && !validationOnly
    && p.startHeadSha === p.preparedHead && !p.mergeInProgress && await headOf(workspace.path) === p.startHeadSha
    && !await git(workspace.path, ["status", "--porcelain"]);
  if (unchanged) updateRun(run.id, { publication: { status: "pending", commitSha: p.startHeadSha }, stage: "publishing" });
  else if (!p.validated) {
    for (let round = 1; ; round++) {
      try { await validateAndCommit(ctx, p, acceptance); break; }
      catch (error) {
        if (!(error instanceof CheckFailure)) throw error;
        result = await correctionRound(ctx, p, result, round, error);
      }
    }
  }
}

async function provisionDatabase({ run, references, cleanup }: Ctx) {
  const databaseConfig = config.workspace.database;
  let database: Change["database"];
  if (databaseConfig) {
    cleanup.databaseRequested = true;
    database = await createRunDatabase(run.id, databaseConfig.image, references);
  }
  const environment: Environment = { ...config.workspace.environment,
    ...Object.fromEntries((databaseConfig?.environment ?? []).map((name) => [name, database!.url])),
  };
  return { databaseConfig, database, environment };
}

export async function validateRefreshedChange(ctx: Ctx, workspace: Workspace, base: string, head: string) {
  stopBefore(ctx.stop, "publication recovery validation");
  if (ctx.cleanup.databaseRequested) await removeRunDatabase(ctx.run.id, ctx.references);
  const { databaseConfig, environment } = await provisionDatabase(ctx);
  const { commands, validationTree } = await checkWorkspace(ctx, { workspace, commandEnvironment: { ...childEnvironment(), ...environment }, databaseConfig, preparedSignature: undefined });
  if (await git(workspace.path, ["rev-parse", `${head}^{tree}`]) !== validationTree || await headOf(workspace.path) !== head) {
    throw new Error("The refreshed commit differs from the validated tree; original work was retained");
  }
  await assertNoCommittedSecrets(workspace, base, validationTree);
  return { headSha: head, commands };
}

async function agentStage(ctx: Ctx, observed: Observed, p: Change, acceptance: Acceptance, { diffPaths, diffBaseSha }: Awaited<ReturnType<typeof readDiffScope>>) {
  const { run, stop } = ctx;
  const { workspace, mainSha, environment, database } = p;
  const evaluated = evaluateContext(run, observed.observation, ctx.manifest);
  updateRun(run.id, { context: evaluated });
  const mergedBehind = await mergeBehind(ctx, observed, p, diffPaths, acceptance);
  if (p.validated) return;
  stopBefore(stop, "workspace preparation");
  const merged = await prepareChangeCommands(ctx, observed, p) || mergedBehind;
  stopBefore(stop, "the agent");
  updateRun(run.id, { stage: "agent" });
  const { result, contextDir, revisions, files } = await runAgent(ctx, {
    environment, sessionFile: latestSessionRun(workspace.id, run.taskId, run.id)?.piSessionFile ?? undefined,
    input: {
      workspace, evaluated, diffBaseSha: merged ? mainSha : diffBaseSha, diffPaths, mainSha, headSha: p.headSha, baseRef: mainSha, mergeInProgress: p.mergeInProgress, validationFailure: p.validationFailure,
      database: database ? { ...database, environment, schemaPrepared: !p.deferred, prepare: config.workspace.prepare, migrate: p.databaseConfig?.migrate } : undefined,
    },
  });
  p.agentInput = { contextDir, revisions, files };
  p.result = result;
  updateRun(run.id, { result: p.result, stage: "validating" });
  await selfReviewStage(ctx, p, evaluated.item, merged ? mainSha : diffBaseSha);
}

export async function changeRun(ctx: Ctx, observed: Observed, resumingDeferred: boolean) {
  const { task, run, manifest } = ctx;
  const acceptance = manifest.acceptance!;
  const { item, github, observation } = observed;
  const acquired = await acquireChangeWorkspace(ctx, observed, resumingDeferred);
  const { workspace, validationOnly, mainSha, startHeadSha } = acquired;
  if (!validationOnly) updateRun(run.id, { workspaceId: workspace.id, mainSha, headSha: startHeadSha });
  const { databaseConfig, database, environment } = await provisionDatabase(ctx);
  const p: Change = {
    ...acquired, headSha: startHeadSha, databaseConfig, database, environment,
    commandEnvironment: { ...childEnvironment(), ...environment }, result: run.result,
    validated: false, validationFailure: undefined, agentInput: undefined, target: undefined,
    preparedSignature: undefined,
    deferred: acquired.mergeInProgress || Boolean(run.retryOfRunId) || acceptance === "conflict_free",
  };
  const scope = await readDiffScope(workspace.path, mainSha, p.preparedHead, Boolean(observed.pullRequest));
  if (validationOnly) p.agentInput = { contextDir: contextDirOf(inferenceRunOf(run).id), revisions: { head: p.headSha, base: scope.diffBaseSha, main: mainSha } };
  else {
    await agentStage(ctx, observed, p, acceptance, scope);
    try {
      if (item.kind === "issue" && manifest.publish.includes("pull_request")) {
        await assertCurrentImplementation(github, task, item.payload.number, observation.baseBranch, workspace.branch);
      }
    }
    catch (error) {
      if (error instanceof CompetingImplementation && p.result?.outcome === "complete") {
        updateRun(run.id, { agentCheckpoint: await checkpointWorkspace(workspace) });
      }
      throw error;
    }
  }
  await validateStage(ctx, p, acceptance);
}
