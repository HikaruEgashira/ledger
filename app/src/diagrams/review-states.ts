// The review-row state machine (docs/review-state-machine.md). Every edge names the code that makes it in `detail`.
import { ALL_STATUSES } from "@hikae/ledger-core";
import type { Edge, Node, Spec } from "./render.ts";

const START = "[start]";
const REEVAL = "reeval";
const DECIDED = "decided";
const OPEN = "open";
const POST = "post_merge";

// col = step from intake to completion, row = lane.
const nodes: Node[] = [
  { id: START, col: 0, row: 2, phase: "start", shape: "start" },
  { id: "candidate", col: 1, row: 2, phase: "intake" },
  { id: "reviewing", col: 1, row: 1, phase: "review", note: "台帳の行には代入されない", dashed: true },
  { id: "waiting_ci", col: 2, row: 1, phase: "review" },
  { id: "queued", col: 2, row: 2, phase: "review" },
  { id: "changes_requested", col: 2, row: 3, phase: "review" },
  { id: "ready_to_approve", col: 3, row: 2, phase: "review" },
  { id: "error", col: 3, row: 3, phase: "review", note: "再同期・取り下げ照合・調査" },
  { id: "approval_pending_verification", col: 4, row: 2, phase: "decided" },
  { id: "escalation", col: 4, row: 3, phase: "decided", note: "escalate runner が決着" },
  { id: "approved", col: 5, row: 2, phase: "decided" },
  { id: "dismissed", col: 1, row: 5, phase: "terminal" },
  { id: "closed", col: 3, row: 5, phase: "terminal" },
  { id: "merged_waiting_release", col: 2, row: 7, phase: "delivery" },
  { id: "release_in_progress", col: 3, row: 7, phase: "delivery" },
  { id: "post_release_monitoring", col: 4, row: 6, phase: "delivery" },
  { id: "recovering", col: 4, row: 8, phase: "delivery", note: "復旧中は期限なし" },
  { id: "recovered_monitoring", col: 5, row: 8, phase: "delivery" },
  { id: "completed", col: 6, row: 7, phase: "terminal" },
  { id: "delivery_abandoned", col: 2, row: 9, phase: "terminal" },
];

const edges: Edge[] = [
  { from: START, to: "candidate", label: "新しい行", detail: "reviewctl/core.ts newRow: 本人指定の URL、GitHub の直接依頼、poller、却下された自分のレビュー" },
  { from: START, to: "queued", bend: -46, label: "webhook・task", detail: "core review.ts applyReview の review_requested と scope、task-reviews.ts の引き渡し" },
  { from: "candidate", to: "dismissed", label: "judge dismissed", detail: "commands.ts commandJudge" },
  { from: "queued", to: "dismissed", bend: 26, label: "judge dismissed", detail: "commands.ts commandJudge: relevance のない queued" },
  { from: "dismissed", to: "candidate", bend: 48, label: "本人の再依頼", detail: "intakectl.ts requestAgain: 判定後の URL 指定" },
  { from: "dismissed", to: "queued", bend: 26, label: "直接依頼・task", detail: "review-requests.ts judgeDirect: login での指名、task-reviews.ts: task worker が自分への依頼と判断" },
  { from: "candidate", to: "queued", label: "judge relevant", detail: "commands.ts commandJudge、review-requests.ts judgeDirect、core pr.ts judge" },
  { from: "queued", to: "changes_requested", label: "request-changes", detail: "commands.ts commandRequestChanges: evaluate が changes_requested のとき投稿" },
  { from: "changes_requested", to: "queued", bend: 40, label: "作者の返信", detail: "core.ts applyLive: AUTHOR_REPLIED" },
  { from: "ready_to_approve", to: "approval_pending_verification", label: "approve 投稿", detail: "commands.ts commandApprove: evaluate が approve のとき投稿" },
  { from: "approval_pending_verification", to: "approved", label: "承認後を確認", detail: "commands.ts commandRecord: 承認後にスレッドと証跡を取り直した" },
  { from: REEVAL, to: "approved", bend: -70, label: "確認済みの承認", detail: "core.ts applyLive と commands.ts commandRecord・commandApprove: 現在の証跡を再確認し、既存の承認を照合" },
  { from: REEVAL, to: "escalation", label: "escalation", detail: "core.ts applyLive: 過去の証跡の verdict が escalation" },
  { from: "escalation", to: "ready_to_approve", label: "回答 Approve", bend: -24, detail: "core review.ts answerRow" },
  { from: "escalation", to: "changes_requested", label: "回答 Request changes", bend: 40, detail: "core review.ts answerRow" },
  { from: DECIDED, to: "queued", label: "PR 更新・CI・変更依頼", bend: -50, detail: "core.ts applyLive: PR_UPDATED、CI_INVALIDATED_DECISION、CI_PENDING、REVIEW_INVALIDATED_DECISION" },
  { from: OPEN, to: "queued", loopLeft: true, label: "head・base・draft・再依頼", detail: "core.ts beginReviewRequest と applyLive と core pr.ts invalidate: BASE_CHANGED、HEAD_CHANGED、DRAFTED" },
  { from: OPEN, to: "closed", label: "close", detail: "core.ts applyLive: state が OPEN でない" },
  { from: OPEN, to: "merged_waiting_release", label: "merge", detail: "core.ts applyLive: state が MERGED" },
  { from: "closed", to: "queued", label: "reopen・再依頼", detail: "intakectl.ts requestAgain、core review.ts applyReview: REOPENED、REQUESTED" },
  { from: "merged_waiting_release", to: "release_in_progress", label: "release started", detail: "core.ts deriveDeliveryStatus、core review.ts applyRelease" },
  { from: "release_in_progress", to: "post_release_monitoring", label: "release succeeded", detail: "core.ts deriveDeliveryStatus" },
  { from: "release_in_progress", to: "recovering", label: "release failed", detail: "core.ts deriveDeliveryStatus、deliveryctl.ts autoRelease: cancelled・skipped は次の実行を追跡" },
  { from: "post_release_monitoring", to: "recovering", label: "劣化・incident", detail: "core.ts deriveDeliveryStatus: observation degraded、incident" },
  { from: "recovering", to: "recovered_monitoring", label: "復旧成功", detail: "core.ts deriveDeliveryStatus: recovery succeeded" },
  { from: "recovered_monitoring", to: "recovering", label: "劣化", bend: 24, detail: "core.ts deriveDeliveryStatus" },
  { from: "post_release_monitoring", to: "completed", label: "complete", detail: "deliveryctl.ts commandComplete: 証跡がそろった。観測の読み取り権限だけが不足なら保留" },
  { from: "recovered_monitoring", to: "completed", label: "complete", detail: "deliveryctl.ts commandComplete: 観測の読み取り権限だけが不足なら保留" },
  { from: "release_in_progress", to: "completed", label: "deploy webhook", detail: "core review.ts applyRelease: deploy 成功が merge commit を含む" },
  { from: POST, to: "delivery_abandoned", label: "承認済み計画なし", detail: "deliveryctl.ts abandon: 計画のある行は期限超過でも調査を継続" },
  { from: "delivery_abandoned", to: POST, bend: 40, label: "旧行の照合", detail: "deliveryctl.ts commandDueAuto: 承認済みの計画と照合できた結果から追跡を再開" },
  { from: "recovering", to: "post_release_monitoring", bend: -48, label: "後続のリリース成功", detail: "以前の失敗は保持。本番未到達の証拠がなければ、完了には復旧の証跡も必要" },
];

export const reviewStates: Spec = {
  title: "レビュー行の状態遷移",
  hint: "辺にカーソルを当てると遷移を起こすコードが出ます",
  phases: [
    { id: "intake", label: "取り込み", fill: "#eef2ff" },
    { id: "review", label: "同期で再評価", fill: "#ecfdf5" },
    { id: "decided", label: "判断済み", fill: "#f0fdfa" },
    { id: "delivery", label: "release・監視", fill: "#fff7ed" },
    { id: "terminal", label: "終端", fill: "#f1f5f9" },
    { id: "start", label: "", fill: "#1f2937" },
  ],
  nodes,
  groups: [
    { id: REEVAL, label: "同期のたびに evaluate をやり直し、その結果の status に移る", members: ["candidate", "reviewing", "waiting_ci", "queued", "changes_requested", "ready_to_approve", "error"] },
    { id: DECIDED, label: "同期で再評価しない", members: ["approval_pending_verification", "escalation", "approved"] },
    { id: OPEN, label: "open の PR", members: [REEVAL, DECIDED], pad: 34 },
    { id: POST, label: "merge 後", members: ["merged_waiting_release", "release_in_progress", "post_release_monitoring", "recovering", "recovered_monitoring"] },
  ],
  edges,
};

/** Statuses in core that the diagram does not draw, and drawn ids core does not know. */
export function drift(): { missing: string[]; unknown: string[] } {
  const drawn = new Set(nodes.filter((n) => n.shape !== "start").map((n) => n.id));
  const known = new Set<string>(ALL_STATUSES);
  return { missing: [...known].filter((s) => !drawn.has(s)), unknown: [...drawn].filter((s) => !known.has(s)) };
}
