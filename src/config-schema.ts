import { type Static, Type } from "typebox";
import Value from "typebox/value";
import { modelSettings, nullable } from "./manifests.ts";
import { workflowSettings } from "./workflows.ts";
import { prGrades } from "./results.ts";

const strict = { additionalProperties: false } as const;
const open = { additionalProperties: true } as const;
const positive = Type.Integer({ minimum: 1 });

const schema = Type.Object({
  harness: Type.Object({
    maxConcurrency: positive, maxConcurrentValidations: positive, commandTimeoutSeconds: positive, commandOutputTailBytes: positive, distillReadBytes: positive, maxOutputBytes: positive, gitNetworkTimeoutSeconds: positive, idlePollSeconds: positive, agentTimeoutSeconds: positive, drainTimeoutSeconds: positive, maxStderrBytes: positive, logTargetChars: positive, logErrorChars: positive, reviewCacheLimit: positive, treeCacheLimit: positive, databaseHealthRetries: positive, databaseHealthIntervalSeconds: positive, databaseHealthTimeoutSeconds: positive, databaseLogTailLines: positive, sqliteBusyTimeoutMs: positive, workerErrorDelaySeconds: positive, sandboxPreflightSeconds: positive,
    retryJitter: Type.Number({ minimum: 0, maximum: 1 }), crashRequeues: Type.Integer({ minimum: 0 }), maxContextRequeues: Type.Integer({ minimum: 0 }), contextRequeueDelaySeconds: Type.Integer({ minimum: 0 }),
    workflowSync: Type.Object({ keepCheckouts: positive, checkTimeoutSeconds: positive }, strict),
    corrections: Type.Object({ incomplete: Type.Integer({ minimum: 0 }), validation: Type.Integer({ minimum: 0 }), format: Type.Integer({ minimum: 0 }) }, strict),
    agentRetry: Type.Object({ maxRetries: Type.Integer({ minimum: 0 }), baseDelayMs: Type.Integer({ minimum: 0 }) }, strict),
    transientErrors: Type.Array(Type.String()),
    logLevel: Type.Enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]),
  }, strict),
  github: Type.Object({
    repository: Type.String(), repositoryPath: Type.String(), baseBranch: Type.String(), auth: Type.Enum(["app", "pat"]), botLogin: Type.String(), botName: Type.String(),
    appId: positive, installationId: positive, fetchIntervalSeconds: positive, readConcurrency: positive, maxCachedResponses: positive, maxCachedChars: positive,
    rateLimitLowFraction: Type.Number({ minimum: 0, maximum: 1 }),
  }, strict),
  bindings: Type.Record(Type.String(), Type.Object({ secret: Type.String(), hosts: Type.Array(Type.String()), header: Type.String(), prefix: Type.Optional(Type.String()) }, strict)),
  context: Type.Object({ inlinePaths: positive, historyRuns: positive, historyBytes: positive, diffStatBytes: Type.Integer({ minimum: 0 }) }, strict),
  relevance: Type.Object({ ignoredPaths: Type.Array(Type.String()) }, strict),
  tools: Type.Object({
    readBytes: Type.Object({ default: positive, max: positive }, strict),
    readDedupMinBytes: Type.Integer({ minimum: 0 }),
    git: Type.Object({
      maxCommits: positive, maxScopeBytes: positive,
      generatedDiffBytes: positive, generatedPaths: Type.Array(Type.String()),
    }, strict),
    grep: Type.Object({
      review: Type.Enum(["legacy", "deterministic"]),
      change: Type.Enum(["legacy", "deterministic"]),
      inlineBytes: Type.Integer({ minimum: 4096, maximum: 16384 }),
    }, strict),
    http: Type.Object({ timeoutSeconds: positive, maxRequestBytes: positive }, strict),
    browser: Type.Object({ steps: positive, sessionSeconds: positive, navigationSeconds: positive, actionSeconds: positive, textCaptureBytes: positive, domScoping: Type.Boolean(), sitemapSamplesPerGroup: positive, sitemapMaxGroups: positive, diagnostics: Type.Object({ consoleEntries: positive, failedRequests: positive, ctas: positive, thirdPartyHosts: positive, entryChars: positive }, strict), defaultViewport: Type.String(), viewports: Type.Record(Type.String({ pattern: "^[a-z][a-z0-9-]*$" }), Type.Object({ width: positive, height: positive }, strict)) }, strict),
    search: Type.Object({ pageSize: positive, excerptChars: positive, maxQueryLength: positive }, strict),
    codemode: Type.Object({
      review: Type.Boolean(),
      change: Type.Boolean(),
      mode: Type.Enum(["on", "only"]),
      inlineBudget: positive,
      maxWorkers: positive,
      models: Type.Boolean(),
    }, strict),
    redactionMarginBytes: positive,
  }, strict),
  d1: Type.Object({
    enabled: Type.Boolean(),
    url: Type.String({ minLength: 1 }),
    extractionsUrl: nullable(Type.String({ minLength: 1 })),
    model: Type.String({ minLength: 1 }),
    tokenEnv: Type.String({ minLength: 1 }),
    certPath: nullable(Type.String()),
    timeoutMs: positive,
    maxRetries: Type.Integer({ minimum: 0 }),
    retryBaseDelayMs: Type.Integer({ minimum: 0 }),
    retryJitterMs: Type.Integer({ minimum: 0 }),
    retryReserveMs: Type.Integer({ minimum: 0 }),
    circuitBreakerThreshold: positive,
    circuitBreakerCooldownMs: Type.Integer({ minimum: 0 }),
    maxWaves: positive,
    waveMaxChars: positive,
    waveMaxItems: positive,
    maxCandidateChunks: positive,
    waveConcurrency: positive,
    maxConcurrency: positive,
    scoreThreshold: Type.Number({ minimum: 0, maximum: 1 }),
    bash: Type.Object({ minChars: positive, maxOutputChars: positive }, strict),
    validation: Type.Object({ minChars: positive, maxOutputChars: positive }, strict),
    browserText: Type.Object({ minChars: positive, maxOutputChars: positive }, strict),
    history: Type.Object({ minChars: positive, maxOutputChars: positive }, strict),
    failureBlocks: Type.Object({ enabled: Type.Boolean(), skipD1OnMatch: Type.Boolean(), maxBlocks: positive, contextLines: Type.Integer({ minimum: 0 }) }, strict),
    navigation: Type.Object({
      enabled: Type.Boolean(), maxFiles: positive, maxHunks: Type.Integer({ minimum: 0 }), maxHunkChars: positive, minDiffPaths: positive, minBodyChars: positive,
      extractMinConfidence: Type.Number({ minimum: 0, maximum: 1 }), topFocusFiles: positive, maxStateChars: positive, maxTitleChars: positive, gitTimeoutMs: positive,
    }, strict),
  }, strict),
  storefront: Type.Object({
    enabled: Type.Boolean(), store: Type.String(), publicHost: Type.String(), model: Type.Optional(modelSettings), siteMapMaxAgeDays: positive, siteMapRetryHours: positive, siteMapPaths: Type.String(), auditPaths: Type.Array(Type.String({ pattern: "^/(?!/)" }), { uniqueItems: true }), screenshotRetentionDays: positive,
    devices: Type.Array(Type.String(), { minItems: 1, uniqueItems: true }),
    limits: Type.Object({ browsers: positive, browserSteps: positive, browserSeconds: positive, confirmationRuns: Type.Integer({ minimum: 0 }), regressionMaxGrade: Type.Enum(prGrades) }, strict),
    loggie: Type.Object({ url: Type.String(), slug: Type.String(), timeoutSeconds: positive }, strict),
    preview: Type.Object({
      themeNamePrefix: Type.String(), themePaths: Type.String(), processingWaitSeconds: positive, processingPollSeconds: positive,
      filesPageSize: Type.Integer({ minimum: 1, maximum: 250 }), filenamesPerRequest: Type.Integer({ minimum: 1, maximum: 50 }), uploadBatch: Type.Integer({ minimum: 1, maximum: 50 }), uploadBatchBytes: positive, requestTimeoutSeconds: positive,
    }, strict),
    lighthouse: Type.Object({ runs: positive, pages: Type.Array(Type.String({ pattern: "^/(?!/)" }), { minItems: 1, uniqueItems: true }), timeoutSeconds: positive, insights: Type.Object({ max: Type.Integer({ minimum: 0 }), items: Type.Integer({ minimum: 0 }), valueChars: positive }, strict) }, strict),
    changes: Type.Object({
      pollMinutes: positive, quietMinutes: Type.Integer({ minimum: 0 }), concurrency: positive, valueBytes: positive, batchRetentionDays: positive, maxPages: positive, summaryEvents: Type.Integer({ minimum: 0 }),
      pageSizes: Type.Object({ products: positive, collections: positive, pages: positive, menus: positive, metafields: positive, shopMetafields: positive, metaobjectDefinitions: positive, metaobjects: positive, events: positive }, strict),
      extraMetafields: Type.Array(Type.String({ pattern: "^[\\w-]+\\.[\\w-]+$" }), { uniqueItems: true }), ignoreMetafields: Type.Array(Type.String({ pattern: "^[\\w-]+\\.[\\w-]+$" }), { uniqueItems: true }),
      metaobjects: Type.Boolean(), ignoreMetaobjectTypes: Type.String(),
    }, strict),
  }, strict),
  cloudflare: Type.Object({
    enabled: Type.Boolean(), accountId: Type.String(), services: Type.Array(Type.String(), { uniqueItems: true }),
    loggie: Type.Object({ url: Type.String(), slug: Type.String(), timeoutSeconds: positive }, strict),
    issues: Type.Object({ types: Type.Array(Type.Enum(["exception", "log"]), { minItems: 1, uniqueItems: true }), minOccurrences: positive, maxOpen: positive, label: Type.String({ minLength: 1 }), pageSize: positive, stackFrames: positive, bodyBytes: positive }, strict),
    context: Type.Object({ occurrences: positive, logEvents: positive, maxBytes: positive, logWindowSeconds: positive }, strict),
  }, strict),
  media: Type.Object({
    cloudflareImages: Type.Object({
      enabled: Type.Boolean(), auth: Type.Enum(["token", "loggie"]), accountId: Type.String(), accountHash: Type.String(), variant: Type.String({ minLength: 1 }), thumbnailVariant: Type.String(),
      thumbnailWidth: Type.Integer({ minimum: 0 }), maxBytes: Type.Integer({ minimum: 0 }), maxDimension: Type.Integer({ minimum: 0 }), timeoutSeconds: Type.Integer({ minimum: 0 }), concurrency: positive,
      baseUrl: Type.String(), deliveryBaseUrl: Type.String(), loggie: Type.Object({ url: Type.String(), slug: Type.String() }, strict),
    }, strict),
  }, strict),
  slack: Type.Object({ enabled: Type.Boolean(), channel: Type.String(), maxRetryAfterSeconds: positive, minimumGapMs: Type.Integer({ minimum: 0 }), maxErrorLength: positive, maxTextLength: positive }, strict),
  workspace: Type.Object({
    sandbox: Type.Boolean(),
    commandMemoryMax: nullable(Type.String({ pattern: "^(?:[1-9]\\d*[KMGT]?|(?:100|[1-9]\\d?)%)$" })),
    packageStore: nullable(Type.String({ pattern: "^/" })),
    environment: Type.Record(Type.String(), Type.String()),
    prepare: Type.Array(Type.Array(Type.String())),
    prepareReview: nullable(Type.Array(Type.Array(Type.String()))),
    prepareInputs: Type.Array(Type.String()),
    database: nullable(Type.Object({ image: Type.String(), environment: Type.Array(Type.String()), migrate: Type.Array(Type.String()) }, strict)),
    validate: Type.Array(Type.Array(Type.String())),
    heavyCommands: Type.Array(Type.String()),
  }, strict),
  providers: Type.Record(Type.String(), Type.Object({
    baseUrl: Type.Optional(Type.String()), api: Type.Optional(Type.String()), apiKey: Type.Optional(Type.String()), authHeader: Type.Optional(Type.Boolean()),
    models: Type.Optional(Type.Array(Type.Object({
      id: Type.String(), name: Type.Optional(Type.String()), reasoning: Type.Optional(Type.Boolean()),
      thinkingLevelMap: Type.Optional(Type.Record(Type.String(), nullable(Type.String()))),
      contextWindow: Type.Optional(positive), maxTokens: Type.Optional(positive),
    }, open))),
  }, open)),
  workflows: Type.Record(Type.String(), workflowSettings),
}, strict);

export type ScratConfig = Static<typeof schema>;

const dotted = (path: string) => path.slice(1).replaceAll("/", ".");
const where = (path: string, key: string) => [dotted(path), key].filter(Boolean).join(".");

export const configError = (problems: Iterable<string>) => new Error(`Invalid Scrat configuration:\n${[...problems].map((problem) => `- ${problem}`).join("\n")}`);

export function validateConfig(value: unknown): ScratConfig {
  if (Value.Check(schema, value)) {
    const regexErrors: string[] = [];
    value.tools.git.generatedPaths.forEach((pattern, index) => {
      try { new RegExp(pattern); }
      catch (error) { regexErrors.push(`tools.git.generatedPaths.${index}: invalid regular expression (${error instanceof Error ? error.message : String(error)})`); }
    });
    if (regexErrors.length) throw configError(regexErrors);
    return value;
  }
  const problems = new Set<string>();
  for (const { keyword, instancePath, message, params } of Value.Errors(schema, value)) {
    if (keyword === "boolean" || keyword === "anyOf") continue;
    if (keyword === "additionalProperties") for (const key of (params as { additionalProperties: string[] }).additionalProperties) problems.add(`${where(instancePath, key)}: unknown setting`);
    else if (keyword === "required") for (const key of (params as { requiredProperties: string[] }).requiredProperties) problems.add(`${where(instancePath, key)}: required`);
    else problems.add(`${dotted(instancePath) || "config"}: ${message}`);
  }
  throw configError(problems);
}
