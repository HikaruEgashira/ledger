// Lands PRs this ledger approved through the same path as own PRs (authored-prs land): merge now when GitHub reports
// the PR ready, otherwise enable GitHub auto-merge so it lands once the remaining checks pass. Only a row whose approval
// was verified against the live head and base qualifies, and the merge is pinned to that head.
// Opt-in with approved_merge = true; reviewctl-serve runs it with GHTKN_APP = authored_auto_merge_app.
import { isRelevant } from "../../../packages/core/src/review-target.ts";
import { land, landPlan, mergeView } from "../authored-prs.ts";
import { localConfig } from "../lib/org.ts";
import { hasConfirmedApproval, parsePrUrl, printJson, readLedger } from "./core.ts";

type Obj = Record<string, any>;
export type View = (repository: string, number: number) => { live: Obj; defaultMethod: string };
export type Land = (url: string, head: string, method: string, now: boolean) => void;

export function mergeCandidate(row: Obj, live: Obj): string | null {
  if (live.state !== "OPEN") return `state ${live.state}`;
  if (live.isDraft) return "draft";
  if (!hasConfirmedApproval(row, live)) return "approval not verified for the live head";
  return null;
}

export function mergeRows(rows: Obj[], viewer: View = (r, n) => mergeView(r, n), lander: Land = land): Obj[] {
  const out: Obj[] = [];
  // A sync can drop a landed approval's row back to queued ("review evidence is missing") while the verified approval
  // still matches the live head; the queue then never re-reviews it, so it would sit approved and unmerged.
  for (const row of rows.filter((r) => isRelevant(r) && (r.status === "approved" || (r.status === "queued" && r.approval)))) {
    try {
      const [repository, number] = parsePrUrl(row.url);
      const { live, defaultMethod } = viewer(repository, number);
      const skip = mergeCandidate(row, live);
      if (skip) {
        out.push({ url: row.url, result: "skip", reason: skip });
        continue;
      }
      const plan = landPlan(live, defaultMethod);
      if (!plan.ok || "close" in plan) {
        out.push({ url: row.url, result: "skip", reason: plan.ok ? "empty diff" : plan.reason });
        continue;
      }
      lander(row.url, live.headRefOid, plan.method, plan.now);
      out.push({ url: row.url, result: plan.now ? "merged" : "auto-merge", method: plan.method.slice(2) });
    } catch (e) {
      out.push({ url: row.url, result: "fail", reason: (e as Error).message });
    }
  }
  return out;
}

export function commandMergeApproved(args: { ledger: string }): void {
  if (localConfig().approved_merge !== true) return;
  for (const event of mergeRows(readLedger(args.ledger))) printJson(event);
}
