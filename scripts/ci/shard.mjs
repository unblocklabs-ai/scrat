import assert from "node:assert/strict";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { scenarios } from "../../test/scenario.mjs";

const [command, mode, indexText, countText] = process.argv.slice(2);
const index = Number(indexText), count = Number(countText);
assert.ok(mode === "full" || mode === "readme", "unknown selection mode");
assert.ok(mode === "full" || process.env.GITHUB_EVENT_NAME === "pull_request", "only PR feedback may narrow coverage");
const inventory = mode === "full" ? Object.keys(scenarios) : ["wakeup"];
assert.ok(inventory.every((key) => Object.hasOwn(scenarios, key)));
assert.ok(Number.isInteger(count) && count >= 1 && count <= inventory.length);
assert.equal(count, mode === "full" ? 16 : 1, "incomplete CI matrix");
assert.ok(Number.isInteger(index) && index >= 0 && index < count);

// Durations are weights, not an allowlist: new and previously platform-gated
// cases still run, at the highest observed weight until they have a sample.
const weights = JSON.parse(readFileSync(new URL("./durations.json", import.meta.url)));
const fallback = Math.max(1, ...Object.values(weights));
const weight = (key) => weights[key] ?? fallback;
const bins = Array.from({ length: count }, () => ({ keys: [], weight: 0, docker: false, sandbox: false }));
for (const key of inventory.toSorted((a, b) => weight(b) - weight(a))) {
  const needsDocker = Boolean(scenarios[key].needsDocker);
  const needsSandbox = Boolean(scenarios[key].needsSandbox);
  const effective = (bin) => bin.weight
    + (needsDocker && bin.sandbox ? 30_000 : 0)
    + (needsSandbox && bin.docker ? 30_000 : 0);
  const bin = bins.reduce((a, b) => effective(a) <= effective(b) ? a : b);
  bin.keys.push(key);
  bin.weight += weight(key);
  if (needsDocker) bin.docker = true;
  if (needsSandbox) bin.sandbox = true;
}
const expected = bins[index].keys;
assert.deepEqual(bins.flatMap((bin) => bin.keys).toSorted(), inventory.toSorted(), "partition lost or duplicated a scenario");
assert.ok(expected.length > 0, "empty shard");
const receipt = process.env.SCRAT_TEST_RECEIPT ?? join(process.env.RUNNER_TEMP ?? ".", "scrat-passed.txt");
if (command === "prepare") {
  const output = `SCRAT_TEST_SCENARIOS=${JSON.stringify(expected)}\nSCRAT_TEST_RECEIPT=${receipt}\nSCRAT_NEEDS_SANDBOX=${expected.some((key) => scenarios[key].needsSandbox)}\nSCRAT_NEEDS_SYSTEMD=${expected.some((key) => scenarios[key].needsSystemd)}\nSCRAT_NEEDS_DOCKER=${expected.some((key) => scenarios[key].needsDocker)}\nSCRAT_NEEDS_RG=${expected.some((key) => scenarios[key].needsRg)}\n`;
  process.stdout.write(output);
  if (process.env.GITHUB_ENV) appendFileSync(process.env.GITHUB_ENV, output);
} else if (command === "verify") {
  const passed = readFileSync(receipt, "utf8").trimEnd().split("\n");
  assert.deepEqual(passed.toSorted(), expected.toSorted(), "missing, duplicate or unexpected scenario receipts");
  console.log(`Shard ${index + 1}/${count}: ${passed.length} passed: ${passed.join(", ")}`);
} else throw new Error("Expected prepare or verify");
