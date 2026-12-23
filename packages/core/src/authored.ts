// Where my own PR stands and whose turn it is. Proved in formal/Formal/Authored.lean; check-core.ts compares the two.

export type Reason = "mergeable" | "draft" | "conflicting" | "ci_failed" | "re_request" | "needs_reviewer" | "waiting_ci" | "review_requested" | "blocked" | "behind" | "unresolved_threads";
export type AuthoredStatus = "mine_ready_to_merge" | "mine_changes_requested" | "mine_review_requested";

export interface Review { login: string; state: string; canPush: boolean }
/** pending: currently requested (yellow). responded: latest human review whose author is not re-requested. */
export interface Reviewers { pending: string[]; responded: Review[] }

const AUTHOR_ACTION = new Set<Reason>(["draft", "conflicting", "ci_failed", "re_request", "needs_reviewer", "behind", "unresolved_threads"]);
/** Lean `ball`: the author acts on draft, conflicts, red CI and reviews to answer; otherwise reviewers do, or it merges. */
export const ball = (r: Reason): AuthoredStatus =>
  r === "mergeable" ? "mine_ready_to_merge" : AUTHOR_ACTION.has(r) ? "mine_changes_requested" : "mine_review_requested";

/** Lean `classify`. CLEAN/HAS_HOOKS means GitHub already evaluated branch protection (CODEOWNERS included) as satisfied. */
export function classify(n: { isDraft: boolean; mergeable: string; mergeStateStatus: string; unresolvedThreads?: boolean; checks: string | null }, rv: Reviewers): Reason {
  if (n.isDraft) return "draft";
  if (n.mergeable === "CONFLICTING" || n.mergeStateStatus === "DIRTY") return "conflicting";
  if (n.mergeable === "MERGEABLE" && ["CLEAN", "HAS_HOOKS"].includes(n.mergeStateStatus)) return "mergeable";
  if (n.checks === "FAILURE" || n.checks === "ERROR") return "ci_failed";
  // The legacy re_request reason means the author owes a response to a non-approval.
  const counted = rv.responded.filter((r) => r.state === "APPROVED" && r.canPush);
  if (rv.responded.some((r) => r.state !== "APPROVED")) return "re_request";
  // Running CI is the wait whether or not a review is requested; needs_reviewer is judged after CI settles.
  if (n.checks === "PENDING" || n.checks === "EXPECTED") return "waiting_ci";
  if (!rv.pending.length && !counted.length) return "needs_reviewer";
  if (n.mergeStateStatus === "BEHIND") return "behind";
  if (n.mergeStateStatus === "BLOCKED" && n.unresolvedThreads) return "unresolved_threads";
  if (rv.pending.length) return "review_requested";
  return "blocked";
}
