// The verdict a review row may take now, from facts the evaluator reads off the row, the live PR and the evidence.
// Proved in formal/Formal/Action.lean; check-core.mjs compares the two. Reason strings stay with the host.

export type ReviewAction = "review" | "changes_requested" | "escalation" | "wait_ci" | "approve";
export type Verdict = "approve" | "changes_requested" | "escalation";

export interface ActionFacts {
  /** Review evidence exists. */
  artifact: boolean;
  /** Evidence is for another base/head, from the future, or stale. */
  integrity: boolean;
  verdict: Verdict;
  draft: boolean;
  /** Mergeability or merge state GitHub has computed and that blocks (not UNKNOWN). */
  mergeHard: boolean;
  /** Mergeability or merge state still UNKNOWN (resolves on a later sync). */
  mergeLazy: boolean;
  /** A required gate failed (review agents are advisory, see review-gate.ts). */
  failed: boolean;
  /** A required gate is pending. */
  pending: boolean;
  /** An active review requests changes on this head. */
  changeActive: boolean;
  /** Review threads are unresolved or their verification is stale. */
  threads: boolean;
  /** The evidence has unresolved blocking findings. */
  blocking: boolean;
  /** escalation for incident coordination. */
  incident: boolean;
  /** escalation evidence left diff/security/tests incomplete without an exempt reason. */
  incomplete: boolean;
}

/** Which branch decided, so the host can report the matching reasons. */
export type ActionPath = "missing" | "integrity" | "verdict_changes" | "incident" | "escalation_changes" | "escalation_failed" | "escalation_pending"
  | "escalation_blockers" | "escalation" | "changes" | "failed" | "blockers" | "approve";

/** Lean `reviewAction`. CI and UNKNOWN mergeability alone wait (`wait_ci`); anything else the author must change sends it back to review. */
export function reviewAction(f: ActionFacts): { action: ReviewAction; path: ActionPath } {
  if (!f.artifact) return { action: "review", path: "missing" };
  if (f.integrity) return { action: "review", path: "integrity" };
  if (f.verdict === "changes_requested") return { action: "changes_requested", path: "verdict_changes" };
  const nonCi = f.draft || f.mergeHard || f.threads;
  if (f.verdict === "escalation") {
    if (f.incident) return { action: "escalation", path: "incident" };
    if (f.changeActive || f.blocking) return { action: "changes_requested", path: "escalation_changes" };
    if (f.failed) return { action: nonCi ? "review" : "wait_ci", path: "escalation_failed" };
    // Pending CI never hides what the author must still change: draft, a computed merge block, threads, gaps.
    if (f.pending) return { action: nonCi || f.incomplete ? "review" : "wait_ci", path: "escalation_pending" };
    if (nonCi || f.mergeLazy || f.incomplete) return { action: nonCi || f.incomplete ? "review" : "wait_ci", path: "escalation_blockers" };
    return { action: "escalation", path: "escalation" };
  }
  if (f.changeActive || f.blocking) return { action: "changes_requested", path: "changes" };
  if (f.failed) return { action: nonCi ? "review" : "wait_ci", path: "failed" };
  if (nonCi || f.mergeLazy || f.pending) return { action: nonCi ? "review" : "wait_ci", path: "blockers" };
  return { action: "approve", path: "approve" };
}
