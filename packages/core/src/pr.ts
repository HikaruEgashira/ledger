// PR ledger row statuses and the invalidation transition, shared by ledger (app/src/ledger.ts) and a host
// (src/ledger.mjs). ledger's authored-PR statuses are part of the union.

export const ACTIVE_STATUSES = ["candidate", "queued", "reviewing", "waiting_ci", "changes_requested", "ready_to_approve", "approval_pending_verification",
  "approved", "escalation", "merged_waiting_release", "release_in_progress", "post_release_monitoring", "recovering",
  "recovered_monitoring", "error"] as const;
export const ALL_STATUSES = [...ACTIVE_STATUSES, "completed", "closed", "delivery_abandoned", "dismissed"] as const;
export type PrStatus = (typeof ALL_STATUSES)[number];
/** Statuses before merge: a head change or draft sends these back to queued. */
export const PRE_MERGE: ReadonlySet<string> = new Set(["queued", "reviewing", "waiting_ci", "changes_requested", "ready_to_approve",
  "approval_pending_verification", "approved", "escalation", "error"]);
export const AUTHORED_STATUSES = ["mine_ready_to_merge", "mine_changes_requested", "mine_review_requested"] as const;
export const INVALIDATION_EVENTS = ["CI_COMPLETED", "REQUESTED", "REOPENED", "DRAFTED", "HEAD_CHANGED", "OWNER_ANSWERED"] as const;

/** A changed head, return to draft or owner answer: back to queued; the old head's decision, evidence and CI completion no longer apply, and an approval awaits re-verification. */
export function invalidate<R extends object>(row: R, event: string): R & { status: "queued"; last_event: string } {
  const next: Record<string, unknown> = { ...row, status: "queued", last_event: event };
  delete next.decision;
  delete next.evidence_sha256;
  delete next.ci_completed;
  if (next.approval) next.approval = { ...(next.approval as object), verification: "pending" };
  return next as R & { status: "queued"; last_event: string };
}

/** Lean `Pr.judge`: an agent's relevance judgment is the only edge out of `candidate` (relevant → queued, otherwise dismissed). */
export const judge = (status: string, relevant: boolean): string => (status === "candidate" ? (relevant ? "queued" : "dismissed") : status);

/** Lean `Pr.rejudge`: a request that arrived after the judgment is evidence it never saw, so a dismissed row is judged again; it never skips the judgment. */
export const rejudge = (status: string, requestedAfter: boolean): string => (status === "dismissed" && requestedAfter ? "candidate" : status);
