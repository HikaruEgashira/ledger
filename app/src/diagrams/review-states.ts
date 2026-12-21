// The review-row state machine (docs/review-state-machine.md).
import { ALL_STATUSES } from "@hikae/ledger-core";
import type { Edge, Node, Spec } from "./render.ts";

const START = "[start]";
/** Edges from the pre_merge box leave every status inside it. */
const GROUP = "pre_merge";

// col = step from intake to completion (left to right), row = lane.
const nodes: Node[] = [
  { id: START, col: 0, row: 2, phase: "start", shape: "start" },
  { id: "candidate", col: 1, row: 1, phase: "intake" },
  { id: "dismissed", col: 1, row: 0, phase: "intake" },
  { id: "queued", col: 2, row: 2, phase: "pre_merge" },
  { id: "escalation", col: 2, row: 4, phase: "pre_merge", note: "escalate runner が決着" },
  { id: "waiting_ci", col: 3, row: 1, phase: "pre_merge" },
  { id: "changes_requested", col: 3, row: 3, phase: "pre_merge" },
  { id: "error", col: 3, row: 4, phase: "pre_merge" },
  { id: "ready_to_approve", col: 4, row: 2, phase: "pre_merge" },
  { id: "reviewing", col: 4, row: 4, phase: "pre_merge", note: "台帳では未使用", dashed: true },
  { id: "approval_pending_verification", col: 5, row: 3, phase: "pre_merge" },
  { id: "approved", col: 6, row: 2, phase: "pre_merge" },
  // Delivery folds under pre_merge and runs left to right again.
  { id: "closed", col: 1, row: 6, phase: "terminal" },
  { id: "merged_waiting_release", col: 2, row: 7, phase: "delivery" },
  { id: "release_in_progress", col: 3, row: 7, phase: "delivery" },
  { id: "delivery_abandoned", col: 2, row: 9, phase: "terminal" },
  { id: "post_release_monitoring", col: 4, row: 6, phase: "delivery" },
  { id: "recovering", col: 4, row: 9, phase: "delivery" },
  { id: "recovered_monitoring", col: 5, row: 9, phase: "delivery" },
  { id: "completed", col: 6, row: 7, phase: "terminal" },
];

const edges: Edge[] = [
  { from: START, to: "candidate", label: "poller", detail: "core.ts newRow" },
  { from: START, to: "queued", label: "依頼・scope", detail: "webhook の review_requested・scope（review.ts）、task worker の引き渡し（task-reviews.ts）" },
  { from: "candidate", to: "queued", label: "judge relevant", detail: "pr.ts judge" },
  { from: "candidate", to: "dismissed", label: "judge dismissed" },
  { from: "dismissed", to: "queued", label: "judge やり直し", detail: "commands.ts judge" },
  { from: "queued", to: "queued", label: "review", detail: "証拠なし・古い・draft 等" },
  { from: "queued", to: "waiting_ci", label: "wait_ci", detail: "CI pending・UNKNOWN mergeability だけが残る" },
  { from: "queued", to: "changes_requested", label: "request-changes" },
  { from: "queued", to: "ready_to_approve", label: "approve" },
  { from: "queued", to: "escalation", label: "escalation", detail: "escalate runner に引き継ぎ" },
  { from: "queued", to: "error", label: "失敗", detail: "同期・GitHub 書き込みの失敗" },
  { from: "error", to: "queued", label: "再評価" },
  { from: "changes_requested", to: "error", label: "失敗" },
  { from: "waiting_ci", to: "ready_to_approve", label: "CI green" },
  { from: "waiting_ci", to: "queued", label: "CI 完了・失敗", detail: "CI_INVALIDATED_DECISION" },
  { from: "ready_to_approve", to: "approval_pending_verification", label: "approve 投稿" },
  { from: "ready_to_approve", to: "approved", label: "live で承認確認" },
  { from: "approval_pending_verification", to: "approved", label: "承認後を確認" },
  { from: "approval_pending_verification", to: "error", label: "失敗" },
  { from: GROUP, to: "queued", loopLeft: true, label: "invalidate", detail: "head・base 更新、draft 化、PR 更新、新しい pending CI、再依頼、オーナーの回答" },
  { from: GROUP, to: "closed", label: "close" },
  { from: GROUP, to: "merged_waiting_release", label: "merge" },
  { from: "closed", to: "queued", label: "reopen・再依頼" },
  { from: "merged_waiting_release", to: "release_in_progress", label: "deploy 開始", detail: "deploy が merge を含む（review.ts）" },
  { from: "merged_waiting_release", to: "delivery_abandoned", label: "plan なし", detail: "承認済みの delivery plan なしで merge、release workflow がない" },
  { from: "merged_waiting_release", to: "completed", label: "deploy 成功", detail: "review.ts completeRelease", bend: 80 },
  { from: "release_in_progress", to: "post_release_monitoring", label: "release 成功" },
  { from: "release_in_progress", to: "recovering", label: "release 失敗" },
  { from: "release_in_progress", to: "completed", label: "deploy 成功", detail: "RELEASE_TIMEOUT 経過も含む" },
  { from: "release_in_progress", to: "delivery_abandoned", label: "3 日経過" },
  { from: "post_release_monitoring", to: "recovering", label: "劣化" },
  { from: "post_release_monitoring", to: "completed", label: "証跡そろう", detail: "deliveryctl.ts" },
  { from: "post_release_monitoring", to: "delivery_abandoned", label: "3 日経過" },
  { from: "recovering", to: "recovered_monitoring", label: "復旧" },
  { from: "recovered_monitoring", to: "completed", label: "証跡そろう" },
];

export const reviewStates: Spec = {
  title: "レビュー行の状態遷移（pull_requests.status）",
  hint: "辺にカーソルを当てると遷移を起こすコードが出ます",
  phases: [
    { id: "intake", label: "取り込み", fill: "#eef2ff" },
    { id: "pre_merge", label: "merge 前", fill: "#ecfdf5" },
    { id: "delivery", label: "release・監視", fill: "#fff7ed" },
    { id: "terminal", label: "終端（これ以上動かない）", fill: "#f1f5f9" },
    { id: "start", label: "", fill: "#1f2937" },
  ],
  nodes,
  groups: [{ id: GROUP, label: "pre_merge（PRE_MERGE）", members: nodes.filter((n) => n.phase === "pre_merge").map((n) => n.id) }],
  edges,
};

/** Statuses in core that the diagram does not draw, and drawn ids core does not know. */
export function drift(): { missing: string[]; unknown: string[] } {
  const drawn = new Set(nodes.filter((n) => n.shape !== "start").map((n) => n.id));
  const known = new Set<string>(ALL_STATUSES);
  return { missing: [...known].filter((s) => !drawn.has(s)), unknown: [...drawn].filter((s) => !known.has(s)) };
}
