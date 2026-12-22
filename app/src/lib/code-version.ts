// serve keeps the code it started with; a merged fix never ran until someone restarted it (12/20: #216 merged, the old gate kept rerunning hourly).
import { spawnSync } from "node:child_process";

/** The commit checked out at `root`, or null when git cannot tell. */
export function headOf(root: string): string | null {
  const r = spawnSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() || null : null;
}

/** Whether the checkout moved to another commit since serve started, so serve should exit for launchd to restart it. */
export const codeMoved = (started: string | null, now: string | null): boolean => !!started && !!now && started !== now;

const git = (root: string, ...a: string[]) => spawnSync("git", ["-C", root, ...a], { encoding: "utf8" });

/** Puts the runtime checkout back on main at origin/main: workers run its code, and a side branch kept merged fixes out (12/21: a local branch without #216). Untracked files never block; edits keep a side branch, and on main git's ff refuses only an overlap (12/22: a local db and edits held main 5 merges behind). */
export function runMergedMain(root: string, remote = "origin"): string {
  const edited = !!git(root, "status", "--porcelain", "--untracked-files=no").stdout.trim();
  const branch = git(root, "branch", "--show-current").stdout.trim();
  if (branch !== "main" && edited) return "dirty";
  if (branch !== "main" && git(root, "checkout", "-q", "main").status !== 0) return "checkout_failed";
  git(root, "fetch", "-q", remote, "main");
  if (git(root, "merge", "-q", "--ff-only", `${remote}/main`).status !== 0) return "ff_failed";
  return branch === "main" ? "main" : `left:${branch}`;
}

/** Between retros: takes merged fixes on main only, and leaves whatever side branch someone is on (12/23: fixes merged at 01:27 reached serve at 07:08, about 100 runs later). */
export function followMain(root: string, remote = "origin"): string {
  const branch = git(root, "branch", "--show-current").stdout.trim();
  return branch === "main" ? runMergedMain(root, remote) : `kept:${branch}`;
}

if (import.meta.main && process.argv[2] === "follow") console.log(followMain(process.argv[3] ?? process.cwd()));
if (import.meta.main && process.argv[2] === "main") console.log(runMergedMain(process.argv[3] ?? process.cwd()));
