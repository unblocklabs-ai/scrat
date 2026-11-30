import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";

// Compare the tree actually being tested with its first parent. In particular, an
// added README and a deleted source file must not collapse to one rename.
function selection() {
  const { GITHUB_EVENT_NAME, SCRAT_BASE, SCRAT_HEAD, SCRAT_FORCE_FULL } = process.env;
  if (GITHUB_EVENT_NAME !== "pull_request" || SCRAT_FORCE_FULL !== "false") return "full";
  try {
    const git = (...args) => execFileSync("git", args, { encoding: "utf8" });
    const parents = git("show", "-s", "--format=%P", "HEAD").trim();
    if (!SCRAT_BASE || !SCRAT_HEAD || parents !== SCRAT_BASE + " " + SCRAT_HEAD) return "full";
    const changed = git("diff", "--no-ext-diff", "--no-renames", "--name-only", "-z", "HEAD^1", "HEAD", "--");
    return changed === "README.md\0" ? "readme" : "full";
  } catch (error) {
    console.warn("Diff unavailable; testing everything:", error.message);
    return "full";
  }
}

const mode = selection();
const matrix = Array.from({ length: mode === "full" ? 16 : 1 }, (_, index) => index);
const outputs = `mode=${mode}\nshards=${JSON.stringify(matrix)}\n`;
process.stdout.write(outputs);
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, outputs);
