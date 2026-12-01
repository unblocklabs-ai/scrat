import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const { MODE, SCRAT_ATTEMPT_START, GITHUB_RUN_ATTEMPT } = process.env;
const seconds = (name, fallback) => {
  const text = process.env[name];
  const value = text ? Number(text) : fallback;
  assert.ok(Number.isFinite(value) && value > 0, `Invalid ${name}: ${text}`);
  return value;
};
const queueLimit = seconds("SCRAT_BUDGET_QUEUE_SECONDS", 15) * 1000, jobLimit = seconds("SCRAT_BUDGET_JOB_SECONDS", 75) * 1000;
assert.ok(MODE === "full" || MODE === "readme", "missing selection");
const names = ["plan", "workflow-lint", "typecheck", "knip", ...Array.from({ length: MODE === "full" ? 16 : 1 }, (_, i) => `test-${i}`), "scrat-ci"];
const rows = JSON.parse(readFileSync(0, "utf8")).flatMap((page) => page.jobs);
assert.deepEqual(rows.map((job) => job.name).sort(), names.sort(), "missing, duplicate or unexpected jobs");
const timestamp = (value) => {
  const time = Date.parse(value);
  assert.ok(Number.isFinite(time), "invalid Actions timestamp: " + value);
  return time;
};
const root = timestamp(SCRAT_ATTEMPT_START);
const finished = rows.filter((job) => job.name !== "scrat-ci");
const planDone = timestamp(finished.find((job) => job.name === "plan").completed_at);
const gateReady = Math.max(...finished.map((job) => timestamp(job.completed_at)));
for (const job of rows) {
  const gate = job.name === "scrat-ci";
  assert.equal(job.run_attempt, Number(GITHUB_RUN_ATTEMPT), job.name);
  assert.equal(job.status, gate ? "in_progress" : "completed", job.name);
  assert.equal(job.conclusion, gate ? null : "success", job.name);
  const created = timestamp(job.created_at), started = timestamp(job.started_at);
  const eligible = gate ? gateReady : job.name.startsWith("test-") ? planDone : root;
  // Count dispatch time even if GitHub creates the job row *after* its dependencies finish.
  const wait = started - eligible;
  const elapsed = (gate ? Date.now() : timestamp(job.completed_at)) - started;
  assert.ok(created >= root && started >= created && wait >= 0 && elapsed >= 0, "out-of-order Actions timing: " + job.name);
  console.log(`${job.name}: ${wait / 1000}s eligible to start, ${elapsed / 1000}s on runner${gate ? " (through this check)" : ""}`);
  // The API reports whole seconds; compare its recorded deltas, not implied millisecond precision.
  if (wait >= queueLimit || elapsed >= jobLimit) process.exitCode = 1;
}
