// serve keeps the code it started with; a merged fix never ran until someone restarted it (12/20: #216 merged, the old gate kept rerunning hourly).
import { spawnSync } from "node:child_process";

/** The commit checked out at `root`, or null when git cannot tell. */
export function headOf(root: string): string | null {
  const r = spawnSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() || null : null;
}

/** Whether the checkout moved to another commit since serve started, so serve should exit for launchd to restart it. */
export const codeMoved = (started: string | null, now: string | null): boolean => !!started && !!now && started !== now;
