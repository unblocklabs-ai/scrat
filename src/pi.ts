import { mkdir, readFile, realpath } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { isContextOverflow, isRetryableAssistantError } from "@earendil-works/pi-ai";
import { createAgentSession, createCodemodeExtension, DefaultResourceLoader, defineTool, getAgentDir, SessionManager, SettingsManager, type CodemodeToolDetails } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import Value from "typebox/value";
import type { Logger } from "pino";
import { config } from "./config.ts";
import type { LabelCategory, ThinkingLevel } from "./manifests.ts";
import { db } from "./db.ts";
import { botName, withBotName } from "./identity.ts";
import { getRun, updateRun } from "./run-history.ts";
import type { Run } from "./schema.ts";
import { footerRules, InterruptedError, offeredOutcomes, parseResult, ResultFormatError, type Reviewer, storefrontProblem } from "./results.ts";
import { gitList } from "./git.ts";
import type { Action, ToolName } from "./manifests.ts";
import { createAgentTools } from "./tools.ts";
import type { BrowserScope } from "./scoped-tools.ts";
import { canonicalReviewPaths } from "./review-paths.ts";
import { redactSecrets, SupersededError, transientInferenceCode } from "./errors.ts";
import { dropModelRuntime, sharedModelRuntime } from "./model-runtime.ts";

const withStorefront = (skill: string, shown: boolean) => skill.replace(/^\{\{#storefront\}\}\n([\s\S]*?)^\{\{\/storefront\}\}\n/gm, (_, body: string) => shown ? body : "");

function correctionMessage(error: string, requireGrade: boolean, storefront: boolean, requireLabels: boolean, selfReview: boolean, acceptDecision: boolean) {
  return `Your previous final answer was not accepted: ${error}.\n\nSend your complete final answer again, with the same content, correctly formatted. It must end with these footer lines, in this order:\n${footerRules(requireGrade, storefront, requireLabels, selfReview, acceptDecision)}`;
}

function continuationMessage(requireGrade: boolean, storefront: boolean, requireLabels: boolean, selfReview: boolean, acceptDecision: boolean) {
  return `Your assessment was returned incomplete. Finish the remaining inspection, then return the full final assessment. It must end with these footer lines, in this order:\n${footerRules(requireGrade, storefront, requireLabels, selfReview, acceptDecision)}`;
}

export function saveReviewer(runId: string, index: number, patch: Partial<Reviewer>) {
  db.transaction((transaction) => {
    const current = getRun(runId, transaction)!;
    updateRun(runId, { reviewers: current.reviewers.map((reviewer, i) => i === index ? { ...reviewer, ...patch } : reviewer) }, transaction);
  });
}

export type PiOptions = {
  run: Run; cwd: string; tools: readonly ToolName[]; scoped: Pick<Action, "mode" | "http" | "codemode" | "acceptDecision"> & { browser?: BrowserScope };
  storefront?: boolean; contextDir?: string; revisions?: Record<string, string>; baseSha?: string;
  environment?: NodeJS.ProcessEnv; log: Logger; stop?: AbortSignal;
  getLiveToolCallIds?: () => Set<string>;
  isNestedToolCall?: (toolCallId: string) => boolean;
};

function createScratCodemodeExtension(options: Parameters<typeof createCodemodeExtension>[0]): ReturnType<typeof createCodemodeExtension> {
  const base = createCodemodeExtension(options);
  return (pi) => {
    base(pi);
    pi.on("tool_result", (event) => {
      if (event.toolName !== "codemode") return undefined;
      const content = event.content.map((part) => (part.type === "text" ? { ...part, text: redactSecrets(part.text) } : part));
      const details = event.details as CodemodeToolDetails | undefined;
      const redactedDetails = details?.calls
        ? {
            ...details,
            calls: details.calls.map((call) => ({
              ...call,
              args: redactSecrets(call.args),
              ...(call.error ? { error: redactSecrets(call.error) } : {}),
            })),
          }
        : details;
      return { content, details: redactedDetails };
    });
  };
}

export type SubmitResultSpec = {
  schema: Record<string, unknown>;
  description?: string;
};

export async function executePi(options: PiOptions, { context, sessionFile, reviewerIndex, onSession, requireGrade = false, labelCategories, followUp, submitResult, selfReview = false }: {
  context: string;
  sessionFile?: string;
  reviewerIndex?: number;
  onSession?: (details: Pick<Reviewer, "piSessionId" | "piSessionFile" | "thinkingLevel">) => void;
  requireGrade?: boolean;
  labelCategories?: readonly LabelCategory[];
  followUp?: string;
  submitResult?: SubmitResultSpec;
  selfReview?: boolean;
}) {
  const { run, cwd, tools, scoped, storefront = false, baseSha, log, stop } = options;
  const readOnly = scoped.mode === "review";
  const acceptDecision = scoped.acceptDecision === true;
  const statuses = offeredOutcomes(acceptDecision);
  const modelRuntime = await sharedModelRuntime();
  const model = modelRuntime.getModel(run.provider, run.model);
  if (!model) {
    dropModelRuntime();
    throw new Error(modelRuntime.getError() ?? `Configure a Pi model for ${run.provider}/${run.model}`);
  }
  const thinkingLevel = run.thinkingLevel as ThinkingLevel;
  let liveToolCallIds: (() => Set<string>) | undefined;
  const nestedToolCallIds = new Set<string>();
  const { names, customTools, paths, gitPaths, basePaths, close } = await createAgentTools(
    {
      ...options,
      getLiveToolCallIds: () => liveToolCallIds?.() ?? new Set<string>(),
      isNestedToolCall: (toolCallId) => nestedToolCallIds.has(toolCallId),
    },
    reviewerIndex,
  );
  const browsing = names.includes("browser"), graded = storefront && requireGrade;
  let submittedData: Record<string, unknown> | undefined;
  const extraTools: NonNullable<Parameters<typeof createAgentSession>[0]>["customTools"] = [...customTools];
  const toolNames: string[] = [...names];
  if (submitResult) {
    const rawProps = (typeof submitResult.schema.properties === "object" && submitResult.schema.properties !== null
      ? submitResult.schema.properties : {}) as Record<string, unknown>;
    if (Object.hasOwn(rawProps, "status")) {
      throw new Error('submit_result schema must not define reserved property "status"');
    }
    const rawReq = Array.isArray(submitResult.schema.required) ? submitResult.schema.required.filter((k): k is string => typeof k === "string") : [];
    const wrappedSchema = {
      type: "object",
      additionalProperties: false,
      ...submitResult.schema,
      properties: {
        status: { type: "string", enum: [...statuses], description: "Completion status of the assigned task." },
        ...rawProps,
      },
      required: [...new Set(["status", ...rawReq])],
    };
    const submitToolSchema = Type.Unsafe<Record<string, unknown>>(wrappedSchema);
    const submitTool = defineTool({
      name: "submit_result",
      label: "Submit structured result",
      description: submitResult.description ?? "Record your structured result payload before sending your final Markdown response.",
      parameters: submitToolSchema,
      async execute(_id, params) {
        if (!Value.Check(submitToolSchema, params)) {
          const [err] = Value.Errors(submitToolSchema, params);
          throw new Error(`Invalid submit_result payload${err ? ` at ${err.instancePath || "/"}: ${err.message}` : ""}`);
        }
        submittedData = params as Record<string, unknown>;
        return { content: [{ type: "text", text: "Structured result recorded. Now send your concise Markdown report as your final response." }], details: { recorded: true } };
      },
    });
    extraTools.push(submitTool);
    toolNames.push("submit_result");
  }
  const codemodeEnabled = (scoped.codemode ?? (readOnly ? config.tools.codemode.review : config.tools.codemode.change)) && names.length > 0;
  if (codemodeEnabled) process.env.PI_CODEMODE_MAX_WORKERS = String(config.tools.codemode.maxWorkers);
  const settingsManager = SettingsManager.inMemory({ retry: config.harness.agentRetry });
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir: getAgentDir(), settingsManager, noExtensions: true, noSkills: true,
    extensionFactories: codemodeEnabled
      ? [createScratCodemodeExtension({ mode: config.tools.codemode.mode, inlineBudget: config.tools.codemode.inlineBudget, models: config.tools.codemode.models })]
      : [],
    appendSystemPromptOverride: (base) => [...base,
      `${botName} handles Git commits, pushes, GitHub comments, labels, and PR creation. Do not publish or commit changes yourself.`,
      "Use dependency implementations from this workspace and its lockfile. Another checkout or a globally cached version is not evidence for this revision.",
      ...readOnly ? [] : [`Keep working notes in ${resolve(cwd, ".scrat/notes.md")} (Git-ignored, never committed or published): the plan, decisions and why, findings, checks run and their results, and what remains. Update it at each milestone, keep it short, and read it first, if it exists, when resuming or after context compaction.`,
        `Your final response is published as written after ${botName} validates, commits and pushes your changes; do not mention ${botName}, its validation or the commit state.`,
        "Do not add workarounds for this workspace's environment (browser flags, paths, sandbox settings) to the repository; if a check cannot run here, say so.",
        "Test bar: tests earn their place; each one slows every later build and change, so a change adds none by default. Add one only when you can name the behavior or contract it protects, the credible regression that would make it fail and why existing coverage misses that failure, and it needs no production seam (export, flag, wrapper, hook) that only tests use. One test at the boundary that owns the contract covers it: extend an existing case or fixture before adding a file, and never replay the scenario at other layers (unit, repository, component, end-to-end). A regression test must demonstrably fail on the pre-fix code for the intended reason. When your change intentionally alters behavior, update or delete the tests coupled to the old behavior or implementation instead of working around them.",
        "Leave your changes uncommitted in the workspace.",
        `Do not run full lint, type-check, verify, build or e2e suites as routine checks; ${botName} validates after you finish and sends failures back into this session. When the task itself needs a full run (a benchmark or measurement, or reproducing a failure only the full suite shows), run it in the foreground; ${botName} queues it for a heavy-check slot, so it may wait. Never background heavy commands (\`&\`, \`nohup\`). Targeted checks are always fine. End your turn when the change is ready.`,
        "Do not assume a database, browser or installed dependencies are present. Do not obtain production secrets or use shared databases to fill environment gaps.",
        `When \`database\` is supplied, ${botName} owns a fresh PostgreSQL container for this run. Its \`environment\` values are already injected into bash commands; use this run's values, not URLs from earlier session history. ${botName} runs configured preparation and migrations before inference and again after your changes, followed by configured validation. Retained failed work may need repair first: when \`database.schemaPrepared\` is false, finish any merge or repair the failed proposal, then run the supplied prepare/migration commands before database-dependent checks. Add new migrations for schema changes rather than rewriting applied history. Do not remove or replace the run's container or connect to a shared database.`],
      ...readOnly ? [`This session is read-only. Use the available read/search/git${browsing ? " and browser" : ""} tools; do not modify files, implement a fix, or claim to have run shell commands, tests${browsing ? " or live integrations; report only the browser checks you performed" : ", browser checks or live integrations"}.`] : [],
      "Tool rules:",
      ...tools.includes("git") ? [
        "- git `show` needs both `path` and `revision`; `log` takes `revision`; `diff` and `diff_stat` need both `from` and `to`. `head`, `base` and `main` are accepted; there are no defaults for `show` or `diff`.",
        "- A revision is a 7-40 char lowercase hex commit SHA or a named one (head, base, main, plus previousMain and previousHead when the input has `previous`). No `^`/`~` suffixes.",
      ] : [],
      "- Never repeat a failed call unchanged; read the error, change the argument, or switch tools.",
      `- Before reading a path you have not seen listed, list it first (\`ls\`, \`find\`${readOnly ? ", or \`diffPaths\`" : ""}). Do not guess repo layouts or config names.`,
      ...readOnly && (tools.includes("read_base") && baseSha || tools.includes("git")) ? [`- A path the PR deletes or renames is missing from the head checkout; read it with ${tools.includes("read_base") && baseSha ? "`read_base`" : "`git show` with revision=base"}${tools.includes("read_base") && baseSha && tools.includes("git") ? " if you have it, otherwise `git show` with revision=base" : ""}.`] : [],
      "- Look inside `node_modules/<pkg>` only after listing it or reading its `package.json` `main`/`exports`.",
      ...readOnly ? ["- Reviews have no shell and no `bash`.", "- Before calling code unused, verify the relevant consumer paths. Cite original head/base source, not a search preview."] : [],
      (readOnly ? config.tools.grep.review : config.tools.grep.change) === "deterministic"
        ? "- `grep` is Rust regex: no lookahead or backreferences; set `literal: true` for exact text and `mode: \"files\"` for broad inventories. Counts cover the stated search scope; reduced output is for navigation and a partial scan cannot establish absence — narrow or read the spill file when missing results matter."
        : "- `grep` is Rust regex: no lookahead or backreferences; set `literal: true` for exact text.",
      ...codemodeEnabled ? ["- `codemode` runs JavaScript in a QuickJS sandbox against your available tools; intermediate tool outputs stay inside the script, so use it to batch parallel reads/greps/git diffs (`Promise.allSettled`) or filter large outputs before returning concise findings."] : [],
      submitResult
        ? `Before ending your final response, call the \`submit_result\` tool with your complete structured payload (including \`status\`: ${acceptDecision ? "complete, incomplete, or needs_decision" : "complete or incomplete"}), then return your concise Markdown report as your final response.`
        : `End your final Markdown response with exactly one line: ${acceptDecision ? "SCRAT_STATUS: complete, SCRAT_STATUS: incomplete, or SCRAT_STATUS: needs_decision" : "SCRAT_STATUS: complete or SCRAT_STATUS: incomplete"}. Complete means the assigned work is finished, not merely that this session ended. For reviews, a complete assessment may contain defects, find the issue unready, or conclude that it needs a human decision; use incomplete only if the assessment itself cannot be completed. For implementation, partial code or unresolved blockers that prevent finishing the change are not complete; an unrun external check (another OS, live credentials, manual QA) after finishing the change and workspace checks is not a blocker — mark complete and list it under Validation. The harness withholds incomplete implementations from publication. Put an issue's SCRAT_READY marker before the status line, only when warranted.`,
    ],
  });
  await resourceLoader.reload();
  await mkdir("data/pi-sessions", { recursive: true });
  const sessionDir = await realpath("data/pi-sessions");
  const sessionManager = sessionFile
    ? SessionManager.open(join(sessionDir, basename(sessionFile)), sessionDir, cwd)
    : SessionManager.create(cwd, sessionDir);
  const { session } = await createAgentSession({
    cwd, modelRuntime, model, thinkingLevel, settingsManager, sessionManager, resourceLoader,
    tools: codemodeEnabled ? [...toolNames, "codemode"] : toolNames, customTools: extraTools,
  });
  liveToolCallIds = () => {
    const ids = new Set<string>();
    for (const message of session.messages) {
      if (message.role === "toolResult" && typeof message.toolCallId === "string") ids.add(message.toolCallId);
    }
    return ids;
  };
  try {
    const sessionDetails = {
      piSessionId: session.sessionId, piSessionFile: session.sessionFile,
      thinkingLevel: session.thinkingLevel,
    };
    if (onSession) onSession(sessionDetails);
    else if (reviewerIndex === undefined) updateRun(run.id, sessionDetails);
    else saveReviewer(run.id, reviewerIndex, sessionDetails);
    const brief = (value: unknown) => typeof value === "string" ? redactSecrets(value).slice(0, config.harness.logTargetChars) : undefined;
    const targets = new Map<string, Record<string, unknown>>();
    session.subscribe((event) => {
      if (event.type === "tool_execution_start") {
        const parentToolCallId = "parentToolCallId" in event && typeof event.parentToolCallId === "string" ? event.parentToolCallId : undefined;
        if (parentToolCallId) nestedToolCallIds.add(event.toolCallId);
        const { path, pattern, operation, command, revision, from, to } = event.args ?? {};
        targets.set(event.toolCallId, { path: brief(path), pattern: brief(pattern), operation: brief(operation), command: brief(command), revision: brief(revision), from: brief(from), to: brief(to) });
        log.debug({ event: "pi.tool_started", tool: event.toolName, toolCallId: event.toolCallId, ...(parentToolCallId ? { parentToolCallId } : {}) });
      }
      if (event.type === "tool_execution_end") {
        nestedToolCallIds.delete(event.toolCallId);
        const target = targets.get(event.toolCallId);
        targets.delete(event.toolCallId);
        if (event.toolName === "codemode") {
          const details = event.result?.details as CodemodeToolDetails | undefined;
          log.info({ event: "pi.codemode_completed", toolCallId: event.toolCallId, isError: event.isError, nestedCalls: details?.calls?.length ?? 0 });
        }
        if (event.isError) {
          const text = (event.result?.content ?? []).map((part: { text?: string }) => part.text ?? "").join(" ").split("\n\nReceived arguments:")[0]!;
          const error = redactSecrets(text).replace(/\s+/g, " ").trim();
          log.warn({ event: "pi.tool_failed", tool: event.toolName, toolCallId: event.toolCallId, ...target, err: event.toolName === "bash" ? error.slice(-config.harness.logErrorChars) : error.slice(0, config.harness.logErrorChars) });
        }
      }
    });
    const prompt = async (text: string) => {
      if (stop?.aborted && stop.reason instanceof SupersededError) throw stop.reason;
      const started = performance.now();
      let timedOut = false, drained = false, superseded = false, drainTimer: NodeJS.Timeout | undefined;
      const timer = setTimeout(() => { timedOut = true; void session.abort(); }, config.harness.agentTimeoutSeconds * 1000);
      const onStop = () => {
        if (stop?.reason instanceof SupersededError) { superseded = true; void session.abort(); return; }
        drainTimer = setTimeout(() => { drained = true; void session.abort(); }, config.harness.drainTimeoutSeconds * 1000);
      };
      if (stop?.aborted) onStop(); else stop?.addEventListener("abort", onStop, { once: true });
      try { await session.prompt(text, { expandPromptTemplates: false }); }
      catch (error) { if (!timedOut && !drained && !superseded) throw error; }
      finally { clearTimeout(timer); clearTimeout(drainTimer); stop?.removeEventListener("abort", onStop); }
      if (superseded) throw stop!.reason;
      if (timedOut) throw Object.assign(new Error(`Agent turn exceeded ${config.harness.agentTimeoutSeconds} seconds and was aborted after ${Math.round((performance.now() - started) / 1000)} seconds`), { code: "AGENT_TIMEOUT" });
      if (drained) throw new InterruptedError(`Agent turn was still running ${config.harness.drainTimeoutSeconds} seconds after the worker was told to stop and was aborted`);
    };
    await prompt(followUp ?? `${withStorefront(withBotName(await readFile(run.skill, "utf8")), storefront)}\n\n${context}`);
    let continuations = 0, regressionReported = false;
    for (let corrections = 0; ; corrections++) {
      const last = session.messages.findLast((message) => message.role === "assistant");
      if (!last || last.stopReason !== "stop") {
        if (!last) throw new Error("Pi returned no assistant response");
        const transient = !isContextOverflow(last, model.contextWindow) && (isRetryableAssistantError(last)
          || last.stopReason === "error" && config.harness.transientErrors.some((pattern) => new RegExp(pattern, "i").test(last.errorMessage ?? "")));
        const error = new Error(last.errorMessage || `Pi stopped: ${last.stopReason}`);
        if ("errorStack" in last && typeof last.errorStack === "string") error.stack = last.errorStack;
        if ("errorName" in last && typeof last.errorName === "string") error.name = last.errorName;
        throw Object.assign(error, {
          evidence: JSON.stringify({ provider: run.provider, model: run.model, responseId: last.responseId, durationMs: last.durationMs, stopReason: last.stopReason }),
          ...transient ? { code: transientInferenceCode } : {},
        });
      }
      try {
        const output = session.getLastAssistantText()?.trim() ?? "";
        let result: ReturnType<typeof parseResult> & { data?: Record<string, unknown> };
        if (submitResult) {
          if (!submittedData) {
            throw new ResultFormatError("Call the submit_result tool with a valid structured payload before ending your response");
          }
          const outcome = submittedData.status as typeof statuses[number];
          const text = output || (typeof submittedData.markdown === "string" ? submittedData.markdown.trim() : "");
          if (!text) throw new ResultFormatError("Provide a non-empty Markdown report in your final response after calling submit_result");
          result = { outcome, text, paths: [], ready: false, data: submittedData };
        } else {
          if (!output) throw new ResultFormatError("Pi returned an empty response");
          result = parseResult(output, [], { requireGrade, labelCategories, selfReview, acceptDecision });
        }
        const problem = graded && result.outcome === "complete" ? storefrontProblem(result, config.storefront.limits.regressionMaxGrade, regressionReported) : undefined;
        regressionReported ||= result.storefront === "regression";
        if (problem) throw new ResultFormatError(problem);
        if (readOnly && result.outcome === "incomplete" && continuations < config.harness.corrections.incomplete) {
          continuations++;
          log.warn({ event: "pi.incomplete_continue", attempt: continuations });
          submittedData = undefined;
          await prompt(submitResult
            ? "Your assessment was returned incomplete. Finish the remaining inspection, call `submit_result` with the final payload, and return the full Markdown report."
            : continuationMessage(requireGrade, graded, labelCategories !== undefined, selfReview, acceptDecision));
          corrections--;
          continue;
        }
        const tracked = await gitList(cwd, ["ls-files", "-z"]);
        const baseTracked = baseSha && (basePaths.size || gitPaths.size)
          ? await gitList(cwd, ["ls-tree", "-r", "--name-only", "-z", baseSha]) : [];
        const gitTracked = baseTracked.length ? [...tracked, ...baseTracked] : tracked;
        return { ...result, paths: [...new Set([
          ...canonicalReviewPaths([...paths], tracked), ...canonicalReviewPaths([...basePaths], baseTracked),
          ...canonicalReviewPaths([...gitPaths], gitTracked),
        ])] };
      } catch (error) {
        if (!(error instanceof ResultFormatError) || corrections >= config.harness.corrections.format) throw error;
        log.warn({ event: "pi.format_retry", attempt: corrections + 1, err: error });
        const keepValidPayload = Boolean(submitResult && submittedData && error.message.includes("Markdown report"));
        if (!keepValidPayload) submittedData = undefined;
        await prompt(submitResult
          ? keepValidPayload
            ? `Your previous final answer was not accepted: ${error.message}. Your structured payload is already recorded; now return your complete Markdown report.`
            : `Your previous final answer was not accepted: ${error.message}. Call \`submit_result\` with a valid payload and return your complete Markdown report.`
          : correctionMessage(error.message, requireGrade, graded, labelCategories !== undefined, selfReview, acceptDecision));
      }
    }
  } finally {
    try { session.dispose(); } finally { await close(); }
  }
}
