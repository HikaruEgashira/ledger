// Merges PRs this ledger approved: a row whose approval was verified against the live head and base, on an open,
// non-draft PR that GitHub reports as mergeable now. Opt-in with approved_merge = true in config.toml.
import { localConfig } from "../lib/org.ts";
import { type GhResult, ghView, hasConfirmedApproval, printJson, readLedger, runGh } from "./core.ts";

type Obj = Record<string, any>;
export type Merger = (url: string, method: string, head: string) => GhResult | "timeout";

// CLEAN: every requirement met. HAS_HOOKS: mergeable, with pre-receive hooks. Anything else (BLOCKED, BEHIND, DIRTY,
// UNSTABLE, UNKNOWN) waits for the next tick; the review loop handles what changes there.
const READY = new Set(["CLEAN", "HAS_HOOKS"]);
// Tried in order; a repository that disallows one rejects it and the next is tried.
const METHODS = ["--squash", "--rebase", "--merge"];

const ghMerge: Merger = (url, method, head) =>
  runGh(["pr", "merge", url, method, "--match-head-commit", head], { timeoutSec: 120 });

export function mergeCandidate(row: Obj, live: Obj): string | null {
  if (live.state !== "OPEN") return `state ${live.state}`;
  if (live.isDraft) return "draft";
  if (!hasConfirmedApproval(row, live)) return "approval not verified for the live head";
  if (!READY.has(live.mergeStateStatus)) return `mergeStateStatus ${live.mergeStateStatus}`;
  return null;
}

export function mergeRows(
  rows: Obj[],
  viewer: (url: string) => Obj = (u) => ghView(u),
  merger: Merger = ghMerge,
): Obj[] {
  const out: Obj[] = [];
  for (const row of rows.filter((r) => r.status === "approved")) {
    let live: Obj;
    try {
      live = viewer(row.url);
    } catch (e) {
      out.push({ url: row.url, result: "skip", reason: (e as Error).message });
      continue;
    }
    const skip = mergeCandidate(row, live);
    if (skip) {
      out.push({ url: row.url, result: "skip", reason: skip });
      continue;
    }
    let last = "";
    let merged: string | null = null;
    for (const method of METHODS) {
      const r = merger(row.url, method, live.headRefOid);
      if (r !== "timeout" && r.returncode === 0) {
        merged = method.slice(2);
        break;
      }
      last = r === "timeout" ? "gh pr merge timed out" : (r.stderr || r.stdout).trim();
      if (!/not allowed|disabled|not enabled/i.test(last)) break;
    }
    out.push(merged ? { url: row.url, result: "merged", method: merged } : { url: row.url, result: "fail", reason: last });
  }
  return out;
}

export function commandMergeApproved(args: { ledger: string }): void {
  if (localConfig().approved_merge !== true) return;
  for (const event of mergeRows(readLedger(args.ledger))) printJson(event);
}
