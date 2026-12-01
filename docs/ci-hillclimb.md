# Scrat CI hill-climb · 2026-11-30

## Starting point

Base: `b1c1ff01d3f1a4a518a1d221315acbfec206c8aa`. Public organization repository; Actions history empty; no workflow, branch protection or ruleset on main. Apple M1 Pro, 10 logical cores, 16 GiB, Darwin arm64, Node 25.9.0, npm 11.12.1, existing locked dependencies, `/opt/homebrew/bin` first. Fresh private fixture temp directory. No Docker daemon, bubblewrap or systemd user session.

| Unmodified command | Wall | Result |
|---|---:|---|
| `npm run typecheck` | 6.757s | pass |
| `npm run knip` | 1.692s | pass |
| `npm test` (4 workers) | 469.125s | **red**: 131 passed, 1 timed out, 5 platform skips |
| All three, sequential | **477.574s** | **red** |

Static baseline repeatability, five separate invocations on a clean clone of the same base and lockfile: tsc **5.528s p50 / 6.133s sample p95**; Knip **0.664s / 1.381s**. The five samples per command are in the measurement file. The uninstrumented baseline suite ran once; there is no defensible distribution of **whole baseline suite** wall times.

The test runner declared `workflow_repo_sync` timed out at 180.003s and the suite ended at 438.612s; the npm process did not exit until 469.125s. No timeout limit was increased. Of 137 registered scenarios, 132 actually launched children. Across their reported durations: p50 **5.802s**, p95 **28.294s**, sum **1,315.770 scenario-seconds** (nearest rank; timeout counted once at its observed bound, skips excluded). Suite totals are wall clock, not the sum of concurrent tests. These are not PR latency percentiles. The shared machine was not idle: one ancillary hook probe also overlapped the baseline for 9.44s.

| # | Slowest scenario | Seconds | # | Slowest scenario | Seconds |
|--:|---|--:|--:|---|--:|
|1|workflow_repo_sync (timeout)|180.003|11|config_overrides|20.525|
|2|repair_escalation|36.395|12|validation_guards|20.281|
|3|obsolete_pr_autoclose|34.812|13|storefront_review|18.719|
|4|self_repair|33.915|14|commit_review_storefront_failures|18.299|
|5|stale_branch_scrat|29.981|15|item_labels|18.281|
|6|advisory_workflows|29.055|16|base_only_review|17.885|
|7|workflow_replay|28.294|17|storefront_preview|17.876|
|8|workflows|26.214|18|ambiguous_pr|17.686|
|9|review_retry|22.113|19|bot_name|17.160|
|10|manifest_directory|20.989|20|behind_unpublished|17.107|

### Where test time goes

Separate instrumented run on the unchanged base: **781.06s**, 131 pass, the same timeout, five skips. The host was more contended; do not scale these numbers onto the 469.125s run. The table covers the 131 children with complete traces. The timed-out child separately entered its test body at 3.167s; its parent's subprocess promise settled at 213.680s. The missing exit trace is not imputed.

| Phase | Aggregate scenario-s | p50 ms | p95 ms |
|---|--:|--:|--:|
| Parent dispatch to Node profiler preload | 20.905 | 126 | 330 |
| Scenario module and its imports to fixture entry | 58.883 | 332 | 944 |
| Copy writable app and workflow tree | 11.732 | 62 | 237 |
| Git seed, including custom seed callback | 65.328 | 464 | 929 |
| Generate fixture RSA key | 12.677 | 63 | 267 |
| Configure loopback fixture and workflows | 7.715 | 38 | 175 |
| Drizzle template lookup/build and SQLite file copy | 19.175 | 1.17 | 19 |
| DB/schema imports, configuration and SQLite WAL setup | 205.400 | 1,416 | 3,340 |
| Tasks and runner imports | 222.462 | 1,424 | 3,893 |
| Finish wiring fixture | 0.043 | 0.13 | 1.36 |
| **Execute scenario body** | **1,737.251** | **7,794** | **44,355** |
| Close SQLite and HTTP server | 0.557 | 3 | 13 |
| Remaining process exit | 11.487 | 1 | 35 |
| Exit trace to parent completion | 6.647 | 36 | 139 |

The body row partitions into:

| Observed during body | Aggregate scenario-s | p50 ms | p95 ms |
|---|--:|--:|--:|
| Direct Git subprocess pending only | 202.732 | 1,367 | 3,417 |
| Fired JS timer pending only | 455.775 | 1,517 | 17,152 |
| Both Git and timer pending | 887.869 | 2,526 | 29,653 |
| Neither (app/assertions, other I/O, nested CLIs, scheduling) | 190.874 | 575 | 2,773 |

The probes observed 26,047 direct Git spans and 83,538 fired timer spans. A timer pending during useful work is **not** a removable sleep. Counts exclude cancelled watchdogs and do not recursively instrument grandchildren. The four cold Drizzle pushes took 4.46–4.96s each under load; subsequent schema copies were cheap. The 704,097-byte scenario module matters less than the application graph it imports and the actual Git/CLI work in its scenarios.

Reproduce the profile by applying [ci-profile.patch](ci-profile.patch) to a **disposable copy of the base** with the locked dependencies, setting a fresh private `TMPDIR` and an absolute `SCRAT_PROFILE_JSON` output filename, and running `SCRAT_TEST_CONCURRENCY=4 npm test` with Node 25.9.0. Only the instrumented copy writes these traces. Per-ID timing and exit evidence is in [ci-measurements.json](ci-measurements.json).

## Tool comparisons

Same base, dependencies, flags and 117 project files; one clean measurement per tool unless noted. These were separate runs, not substituted for the baseline above.

| Candidate | Wall | Decision and evidence |
|---|---:|---|
| TypeScript 5.9.3 | 8.186s | Replaced by stable 7.0.2 as the required compiler (see below). |
| Native preview 7.0.0-dev.20260707.2 / stable TS 7.0.2 | 3.355s / 3.511s | Both pass clean and report the same intentional TS2322, TS18048 and TS1294 errors. Native enumerates 2,161 files vs 2,169; the difference is eight byte-identical duplicate Octokit declaration entry points. No project file or probed diagnostic missed. Not proof of universal parity; prefer stable for an optional shadow check. |
| Same tsc, incremental | 19.464s cold / 9.111s warm | Changed input still produced all three diagnostics (5.592s). No demonstrated win over canonical tsc in this sample. |
| Node Knip 6.42.1 / Bun-backed Knip | 2.313s / 1.762s | Node passed and caught an injected unused file and export. Bun falsely reported `undici` unused despite runtime imports in `src/d1.ts` and `src/scoped-tools.ts`. Keep Node. |
| Oxlint 1.96.0 | 0.210s | 96 default rules, 121 files, 24 existing diagnostics; strict run exits 1. It passed the orphan file with invalid types. Complementary to Knip and tsc, not a substitute. Triage diagnostics before adding as a required gate; do not suppress them to get green. |
| Bun 1.4.0 check / lint / fmt | unavailable | All three exited 1: script not found. No existing formatter or general linter to replace. |
| hk 2.15.0 + Pkl 0.33.1 | 21.756s pre-commit / 19.071s pre-push | Both actually ran the canonical tsc and Knip, in parallel, whole-project. No files skipped, no hooks installed. Failed the 9s target; no adoption. These hooks cover static gates, not E2E. |

## Correctness controls

- **Compiler:** Two real workflow modules each pass alone but disagree about a global interface. The old grouped check saw tsc exit 2, reran twice, and returned **0** in **44.36s**. The repaired CLI invokes the same compiler once, emits **TS2717** with the file and line, and exits **1** in **11.50s**. The integration owner also requires a grouped diagnostic and the original single-file diagnostic.
- **Selection:** In a disposable Git merge, changing README plus clamping a work-signal timeout to 1ms leaves the README smoke test green (**2.412s**) but makes `wakeup` fail (**2.104s**, resolved after 22ms). The planner selected full; forcibly labeling the same tree README-only failed the independent final gate. Missing or mismatched parents, non-README paths, `ci:full`, manual dispatch and merge groups all go full.
- **Isolation:** Scenarios change cwd, process environment, module-level configuration, globals, filesystem hooks and fetch. Pooling living JS contexts would require proving resets for all of these. Keep fresh OS processes, SQLite clients, writable copies, Git repositories and loopback servers. Timer cancellation, command timeouts, lock ownership and recovery are observable contracts; do not delete waits that exercise them.

## Experiment ledger

Retained commits (each has its own evidence below):

| Commit on `ci-hillclimb` | Change |
|---|---|
| `3799c72511d6132bea22b2ad25056acbfc9af95f` | Workflow compiler: never turn a failed grouped check green |
| `6ab44bb5521055c3310428c3adea2911b91b765c` | Build suite fixtures once; isolate children, shuffle and record exact IDs |
| `8a15269ac2cd0e697edcf5584534799f5cd0ae8b` | Separate workflow resolution and checkout recovery |
| `2b8335b4eec4b857a23fa425fa7c5ef1de05b755` | Add coverage-checked shards, README selection and budget gates |

| Trial | Measured result | Decision |
|---|---|---|
| Stop recompiling after a grouped error | 44.36s false green → 11.50s correct red | Keep. Original compiler, flags and workflow selection. |
| First template prototype | 0/16, exit 1 in 4.538s | Restore `createHash`; the storefront fixture also needs it. Not a speed result. |
| Suite templates + bytecode cache + lazy runner load | Same 16 cases: 36.259s → 42.882s. Shuffled run then failed `phase2_optimizations` and `d1_filtering`; stopped after 71 pass receipts. | Reject. The D1 and scoped HTTP modules capture `globalThis.fetch` at import time. Deferring imports until after a scenario installs a stub changes which transport runs. Don't special-case those tests. |
| Suite templates, original eager imports, no bytecode cache | Same cohort, four workers: 36.259s → 31.974s, 16/16. One-minute host loads at start: 69.37 vs 32.11. | Keep private snapshots and cleanup; the 4.285s wall improvement is one observation under different load. 117 of the original 137 specs share the default seed; custom seed callbacks still run against fresh Git repos. |
| Split the long workflow CLI case | With the batch fix and same fixture code: one case **88.582s** → both together **52.070s** (40.076s resolution, 50.067s recovery). | Keep. One extra real initial sync buys independent histories. Config validation still exercises both CLI entry points, and candidate rejection, locks, daemon retention and timeout rollback are still real. |
| Full test suite, seed 20261130 | 469.125s red baseline → **262.802s green** on the randomized candidate. | All 132 original runnable IDs **plus one** split ID passed exactly once. Same five platform gates. No added skips, retries or wider timeouts. The 206.323s difference includes removing a timeout; it is not a same-work throughput claim. |
| Default local command, original registration order, 4 workers | **477.574s red → 265.537s green**: tsc 5.254s, Knip 0.812s, tests 259.471s. | All commands exited 0; the 133 exact pass receipts match both shuffled runs. The complete command still misses the 35s local target by 230.537s. |

The seed, bare remote and database are private writable copies per process. A live sample of the template plus ten running/completed fixtures found 11 distinct inodes for each of the SQLite file, seed branch ref and bare branch ref. The suite removed its own tree after normal completion and after the failed 16-case trial.

### Four workers or all ten?

| Same candidate, same order | 4 workers | 10 workers |
|---|---:|---:|
| Matched 16-case cohort, no failures | 29.429s | 22.425s |
| Full randomized suite, same 133 exact pass receipts | 262.802s | **236.017s** |
| Scenario p50 / p95 | 4.953s / 21.716s | 9.828s / 42.367s |
| Longest individual scenario | 55.315s | 98.074s |

Use `SCRAT_TEST_CONCURRENCY=10 npm test` when this Mac is yours to occupy. Keep four as the shared-machine default: ten workers saved 26.785s overall but nearly doubled scenario p95. The two full runs started at one-minute load averages 34.70 and 12.06 respectively. They demonstrate working configurations, not an isolated CPU-scaling curve.

At four workers, eight scenarios still exceed 20s: workflow checkout recovery (55.315s), workflow resolution (48.737s), repair escalation (38.350s), self repair (31.972s), stale-branch recovery (28.554s), obsolete-PR autoclose (23.000s), validation guards (21.716s), review retry (20.527s). Sharding cannot shorten an individual case. Next split the independent invalid-config matrix from valid overlay resolution; preserve the ordered checkout/rollback and publication/retry histories. Do not multiply setup or remove elapsed-time assertions just to satisfy a threshold.

## Test-audit cleanup and TypeScript 7

Same Mac, Node 25.9.0, four workers, shared machine at one-minute load 6–11. Base `de3e064` (TS 5.9.3) against the three follow-up commits. Six duplicated scenarios were folded into their owners (138 → 132 IDs, 127 runnable here), seven false-green checks were repaired, and the compiler moved to `typescript@7.0.2`. Its `bin/tsc` is still a Node launcher for the native binary, so the workflow compiler's `execFile(process.execPath, [tsc, ...])` is unchanged; the grouped-diagnostic controls in `workflow_repo_sync` pass with it.

| Measure | Before | After |
|---|--:|--:|
| `npm run typecheck` | 5.528s p50 (5.254s in the full run) | **1.26s** p50, 1.24–1.28s over 5 runs |
| `npm run knip` | 0.664s p50 | 0.98s p50 (same tool; load noise) |
| Full suite, registration order | 259.471s tests / 265.537s with static | **219.14s**, 127 pass, 0 fail, 5 platform skips |
| Full suite, seed 20261130 | 262.802s | **216.87s**, 127 pass, 0 fail, 5 platform skips |
| Scenario p50 / p95 | 4.953s / 21.716s | 4.342s / 18.551s |
| Longest scenario | 55.315s (workflow checkout recovery) | 31.4s (`repair_escalation`) |
| Clean `npm ci --prefer-offline` | 5.454s | 4.07s (only the host's native compiler package installs) |

Six scenarios still exceed 20s in the suite: `repair_escalation` 31.4s, `self_repair` 29.1s, `workflow_repo_sync` 29.0s, `stale_branch_scrat` 24.5s, `workflow_repo_resolution` 21.8s, `obsolete_pr_autoclose` 20.1s. Run alone they take 29.3s, 27.1s, 26.9s and 19.8s for repair escalation, self repair, checkout recovery and resolution. Resolution's invalid-pin matrix now uses 10 CLI processes instead of 18 and is under 25s, so it was not split. Checkout recovery's rejections each assert rollback to the first checkout, and pruning is observed after the next valid sync, so splitting it would break the ordered history it protects.

`scripts/ci/durations.json` is the mean of the two full runs for all 127 runnable IDs. The five Linux-only IDs keep the highest-weight fallback until a hosted sample exists. All 16 bins sum to 59.9–61.1 scenario-seconds and partition all 132 IDs exactly. The README shard (`wakeup`) took 2.8s of test work. The heaviest local shard took **32.5s**, over the 30s test budget, because `repair_escalation` alone takes about 31s. That scenario is the next target.

## Install and hosted design

Local public GitHub blobless clone (depth 2): **0.685s**. Isolated `npm ci --prefer-offline`: **5.454s** with an empty npm cache, **5.331s** using the populated cache in another empty install directory. Both executed postinstall, including the locked Pi patch. Keep the reproducible install; the whole warm install costs about five seconds here. An installed-tree cache has to beat that including transfer and extraction. Hosted Node provisioning, cache transfer, Docker image pulls and queue delays were not part of those numbers.

The workflow runs canonical tsc, canonical Knip and additive Actionlint in parallel with planning. Only a verified README-only PR gets one scenario. All other PRs, any `ci:full` label, merge groups and main pushes get 16 duration-balanced shards. The manifest is the inventory; weights never select tests. Missing weights get the longest observed duration. Setup restores `node_modules` with `actions/cache`, keyed on OS, architecture, the installed Node version, `package-lock.json` and `patches/`. An exact hit skips `npm ci`; a miss runs `npm ci --prefer-offline` and saves the tree. The push to main seeds the cache that PRs read. Only superseded PR feedback is cancelled. Every Linux shard must produce a passed receipt for each assigned ID or the stable `scrat-ci` gate fails. Docker, bubblewrap/pnpm and a systemd user scope are provisioned where needed.

Checked-in guards are strict: each job <35s, checkout/setup <15s, tsc <5s, Knip and workflow lint each <1s, test work <30s. Repository variables `SCRAT_BUDGET_JOB_SECONDS`, `SCRAT_BUDGET_SETUP_SECONDS` and `SCRAT_BUDGET_QUEUE_SECONDS` override the 35/15/5 defaults without a code change; an invalid value fails the check. The final gate also reads GitHub's timestamps for this attempt and rejects missing jobs, a queue wait of 5s or more after dependencies are satisfied, and runner time of 35s or more including completed jobs' cleanup. GitHub reports whole seconds. A running gate can measure itself only through its final check. A slow green test therefore makes a **red CI budget verdict**.

Local CI-path probes:

| Path | Measurement | Verdict |
|---|---:|---|
| README shard via canonical npm, with prepare and receipt verification | 6.484s (5.811s test work) | 1/1 |
| Predicted longest measured shard, index 5 of 16 | 49.635s (0.212s prepare, **49.215s** test, 0.208s verify) | 7/7; **over budget** |
| Canonical tsc, five separate invocations | 12.857s median, 14.966s sample p95 | All passed; **over budget** |
| Canonical Knip, five invocations | 0.681s median, 0.951s sample p95 | All passed |
| Actionlint + ShellCheck, five invocations | 0.118s median, 0.167s sample p95 | All passed |

Replaying the actual randomized receipts across all 16 bins yielded an exact partition of 138 distinct IDs and accepted all locally complete shards. The shards missing `command_memory`, `database`, `package_store`, `sandbox`, or `validation_resume` **failed verification**. So did a duplicate pass, an incomplete matrix, a narrowed merge group and a synthetic job over budget. This is real local execution plus receipt replay, **not** 16 hosted jobs or a green Linux run.

## Projected time and monthly cost

**Before:** zero hosted runs, $0/month, no PR verdict. A serial port of the measured local checks would take about **8 minutes** before queue and setup, ending red in this baseline. **After:** around **36s README-only / 84s full** to a verdict in the model below; **$0/month** on standard hosted runners. Neither figure is a hosted latency percentile or a prediction of a green run. All **7/7** PRs opened in November touched non-README files. At that mix the **60s median is not demonstrated and the model misses it**; the 120s p95 needs actual hosted history.

Model assumptions: four workers per shard at this Mac's observed per-ID rates; all 16 shards start in parallel; 3s queue per eligible wave, 3s execution each for plan/gate, 12s setup and 2s verification/cleanup per work job. Longest measured scenario = 55.315s; estimate each of the five unknown Linux scenarios at that same duration for planning, **not as a bound**. Under those assumptions the sum of predicted shard test walls is 608.674s, across distinct machines. Tsc (12.857s) is the longest static gate. Full critical path = 3 × 3s queue + 2 × 3s plan/gate + 12s setup + 55.315s work + 2s teardown = 84.315s. Docker pulls, runner limits and cache misses can invalidate the assumptions.

At November's observed **7 PRs opened / 7 merged**, model one full PR run, one full merge group and one post-merge push per PR: **21 workflows, 441 jobs, ~313 aggregate runner-minutes/month** before billing granularity. Extra pushes, label changes and competing repositories are not included. Wall time and summed billable compute are different quantities.

- **Standard GitHub-hosted Linux + merge queue: $0/month** for this public organization repository. Require the queue and `scrat-ci` on `main`, disallow bypass and direct pushes, and protect changes to workflow/selection/receipt code with review. A post-merge push check is not enforcement. [Runner pricing](https://docs.github.com/en/billing/concepts/product-billing/github-actions) · [merge queue](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue).
- **Secrets: $0/month.** No custom secrets; use the automatic read-only token. Do not run untrusted PR code on Scrat's production machine.
- **Blacksmith 4-vCPU Linux x64: optional.** [Advertised](https://www.blacksmith.sh/pricing) $0.008/min and 3,000 free minutes/month. **Estimated $0/month** at this volume if the allowance is available; 500 paid runner-minutes would cost $4. Pilot on the same SHA only if GitHub hosted measurements justify it; bake Node, bubblewrap, pnpm, systemd access and the PostgreSQL image into that runner and measure cold and warm. No provider speed multiplier assumed.

Before making the new gate required, get one full **138/138** Linux run including the five capability-gated cases; investigate any correctness or budget failure. To evaluate the SLO, record the interval from PR update (also record workflow creation) to required verdict, plus per-job eligible queue, setup, work and cleanup. Report p50/p95 separately for code, README-only and merge groups, along with failures and cancellations. Do not pool faster doc-only feedback with merge coverage to declare success.

## Local commit delivery

The supplied worktree's real Git directory is inside `/Users/bek/Desktop/unblocked/scrat/.git`, outside the writable scope. The separate local Git bundle alongside this worktree's README carries the `ci-hillclimb` branch from `b1c1ff0`. The worktree contains the same changed files; its original branch reference was not advanced. To import the exact commits in a **separate clean clone** containing the base, with `ci-hillclimb` not checked out:

```sh
git bundle verify /Users/bek/Desktop/unblocked/scrat-ci-hillclimb/ci-hillclimb.bundle
git fetch /Users/bek/Desktop/unblocked/scrat-ci-hillclimb/ci-hillclimb.bundle refs/heads/ci-hillclimb:refs/heads/ci-hillclimb
```
