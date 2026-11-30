import test, { after, before, describe } from "node:test";
import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { appendFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareFixtures } from "./fixture.mjs";
import { scenarios } from "./scenario.mjs";

const execute = promisify(execFile);
let dockerProbe;
const dockerAvailable = () => dockerProbe ??= execute("docker", ["info"], { timeout: 10_000 }).then(() => true, () => false);

const concurrency = Number(process.env.SCRAT_TEST_CONCURRENCY ?? 1);
assert.ok(Number.isSafeInteger(concurrency) && concurrency > 0, "invalid scenario concurrency");
const receipt = process.env.SCRAT_TEST_RECEIPT;
const selection = process.env.SCRAT_TEST_SCENARIOS;
if (selection !== undefined) {
  if (process.env.npm_lifecycle_event === "test") assert.equal(process.env.GITHUB_ACTIONS, "true", "local npm test always runs the full suite");
  assert.ok(receipt, "a shard must account for every selected scenario");
}
const ids = selection === undefined ? Object.keys(scenarios) : JSON.parse(selection);
assert.ok(Array.isArray(ids) && ids.length && new Set(ids).size === ids.length && ids.every(id => typeof id === "string" && Object.hasOwn(scenarios, id)), "invalid scenario selection");
if (process.env.SCRAT_TEST_SEED !== undefined) {
  let state = Number(process.env.SCRAT_TEST_SEED);
  assert.ok(Number.isInteger(state) && state > 0 && state <= 0xffffffff, "seed must be a positive uint32");
  console.log("Scenario shuffle seed:", state);
  for (let i = ids.length - 1; i > 0; i--) {
    state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
    const j = (state >>> 0) % (i + 1);
    [ids[i], ids[j]] = [ids[j], ids[i]];
  }
}

let directory, env;
before(() => {
  if (receipt) writeFileSync(receipt, "", { flag: "wx" });
  directory = mkdtempSync(join(tmpdir(), "scrat-suite-"));
  prepareFixtures(directory);
  env = { ...process.env, TMPDIR: directory, SCRAT_FIXTURE_TEMPLATE: directory };
});
after(() => { if (directory) rmSync(directory, { recursive: true, force: true }); });
function register(scenario) {
  const { title, needsDocker, needsSandbox, needsSystemd } = scenarios[scenario];
  test(title, { timeout: 180_000 }, async (t) => {
    if (needsSandbox && (process.platform !== "linux" || !existsSync("/usr/bin/bwrap"))) { t.skip("Linux bubblewrap is required for OS isolation"); return; }
    if (needsSystemd && (!process.env.XDG_RUNTIME_DIR || !existsSync("/usr/bin/systemd-run") || !existsSync(`${process.env.XDG_RUNTIME_DIR}/bus`))) { t.skip("A systemd user session is required for per-command memory limits"); return; }
    if (needsDocker && !(await dockerAvailable())) { t.skip("Docker daemon is required for the PostgreSQL integration"); return; }
    try {
      const { stdout } = await execute(process.execPath, [fileURLToPath(new URL("scenario.mjs", import.meta.url)), scenario],
        { env, maxBuffer: 4 * 1024 * 1024, timeout: 170_000 });
      assert.ok(stdout.split("\n").includes("SCENARIO_PASSED " + scenario), `missing success marker for ${scenario}`);
      if (receipt) appendFileSync(receipt, scenario + "\n");
    } catch (error) {
      throw new Error(`${scenario}: ${error.message}\n${error.stderr ?? ""}\n${error.stdout ?? ""}`, { cause: error });
    }
  });
}
describe("scenarios", { concurrency }, () => ids.forEach(register));
