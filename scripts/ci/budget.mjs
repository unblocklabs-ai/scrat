const [command, workBudget] = process.argv.slice(2);
const start = Number(process.env.SCRAT_JOB_START), ready = Number(process.env.SCRAT_JOB_READY);
const end = Date.now();
const guard = (label, time, limit) => {
  if (!Number.isFinite(time) || time < 0 || !Number.isFinite(limit) || limit <= 0) throw new Error(`Missing or invalid timing/budget: ${label}`);
  console.log(`${label}: ${(time / 1000).toFixed(3)}s (budget <${limit}s)`);
  if (time >= limit * 1000) process.exitCode = 1;
};
guard("runner steps", end - start, 35);
if (command) {
  guard("setup", ready - start, 15);
  guard(command, Number(process.env.SCRAT_WORK_DONE) - ready, Number(workBudget));
}
