const seconds = (name, fallback) => {
  const text = process.env[name];
  const value = text ? Number(text) : fallback;
  if (!Number.isFinite(value) || value <= 0) throw new Error(`Invalid ${name}: ${text}`);
  return value;
};
const [command, workBudgetArg] = process.argv.slice(2);
const workBudget = command === "test" ? seconds("SCRAT_BUDGET_TEST_SECONDS", Number(workBudgetArg)) : Number(workBudgetArg);
const start = Number(process.env.SCRAT_JOB_START), ready = Number(process.env.SCRAT_JOB_READY);
const end = Date.now();
const guard = (label, time, limit) => {
  if (!Number.isFinite(time) || time < 0 || !Number.isFinite(limit) || limit <= 0) throw new Error(`Missing or invalid timing/budget: ${label}`);
  console.log(`${label}: ${(time / 1000).toFixed(3)}s (budget <${limit}s)`);
  if (time >= limit * 1000) process.exitCode = 1;
};
guard("runner steps", end - start, seconds("SCRAT_BUDGET_JOB_SECONDS", 75));
if (command) {
  guard("setup", ready - start, seconds("SCRAT_BUDGET_SETUP_SECONDS", 30));
  guard(command, Number(process.env.SCRAT_WORK_DONE) - ready, workBudget);
}
