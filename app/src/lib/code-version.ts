// serve keeps the code it started with; a merged fix never ran until someone restarted it (12/20: #216 merged, the old gate kept rerunning hourly).
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

/** The commit checked out at `root`, or null when git cannot tell. */
export function headOf(root: string): string | null {
  const r = spawnSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() || null : null;
}

/** Whether `root` itself is a git checkout (a linked worktree has a `.git` file). Git would also answer for a repository around an installed copy, and that one is not ours to follow. */
export const isCheckout = (root: string): boolean => existsSync(join(root, ".git"));

/** Whether the checkout moved to another commit since serve started, so serve should exit for launchd to restart it. */
export const codeMoved = (started: string | null, now: string | null): boolean => !!started && !!now && started !== now;

/** Installs what the checked-out lockfile asks for; null on success, else the error. A merge that adds an npm package cannot start before this; ledger-core is linked and follows the checkout by itself. */
export function syncDeps(root: string): string | null {
  const r = spawnSync(process.execPath, ["install", "--frozen-lockfile"], { cwd: join(root, "app"), encoding: "utf8", timeout: 120_000, env: { ...process.env, NODE_USE_SYSTEM_CA: "1" } });
  return r.status === 0 ? null : (r.error?.message ?? (r.stderr.trim() || `exit ${r.status ?? r.signal}`)).slice(-500);
}

/** Whether the two commits ask for different packages; true when git cannot tell. */
export const depsChanged = (root: string, from: string, to: string): boolean =>
  spawnSync("git", ["-C", root, "diff", "--quiet", from, to, "--", "app/package.json", "app/bun.lock", "packages/core/package.json"]).status !== 0;

/** Whether serve may exit for the commit now checked out: at once when its packages are the same, else only once they are in (12/23: an install that failed under launchd would have held every restart). A failure is logged once per commit and tried again on the next call. An installed copy that is no checkout never restarts. */
export function restartGate(root: string, started: string | null, log: (line: string) => void, install = syncDeps): () => boolean {
  if (!isCheckout(root)) return () => false;
  let failed: string | null = null;
  return () => {
    const now = headOf(root);
    if (!codeMoved(started, now)) return false;
    if (!depsChanged(root, started!, now!)) return true;
    const error = install(root);
    if (error === null) return true;
    if (failed !== now) log(`error: bun install for ${now} failed; still running ${started}: ${error}`);
    failed = now;
    return false;
  };
}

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

/** Takes merged fixes on main only, and leaves whatever side branch someone is on (12/23: fixes merged at 01:27 reached serve at 07:08, about 100 runs later). An installed copy that is no checkout has nothing to follow. */
export function followMain(root: string, remote = "origin"): string {
  if (!isCheckout(root)) return "not_a_checkout";
  const branch = git(root, "branch", "--show-current").stdout.trim();
  return branch === "main" ? runMergedMain(root, remote) : `kept:${branch}`;
}

if (import.meta.main && process.argv[2] === "follow") console.log(followMain(process.argv[3] ?? process.cwd()));
