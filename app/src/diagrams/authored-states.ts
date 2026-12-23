// State of a PR I authored (docs/state-machines.md). Every sync reclassifies the PR from live GitHub, so the figure
// shows whose turn it is rather than the three stored statuses; `detail` names the code.
import type { Spec } from "./render.ts";

const START = "[start]";

export const authoredStates: Spec = {
  title: "自分が作者の PR",
  hint: "辺にカーソルを当てると遷移を起こすコードが出ます",
  phases: [
    { id: "mine", label: "自分の番", fill: "#fff7ed" },
    { id: "theirs", label: "相手の番", fill: "#ecfdf5" },
    { id: "terminal", label: "台帳から外れる", fill: "#f1f5f9" },
    { id: "start", label: "", fill: "#1f2937" },
  ],
  nodes: [
    { id: START, col: 0, row: 1, phase: "start", shape: "start" },
    { id: "mine", label: "自分の番", col: 1, row: 1, phase: "mine", note: "mine_changes_requested" },
    { id: "job", label: "respond job", col: 2, row: 1, phase: "mine" },
    { id: "theirs", label: "相手の番", col: 3, row: 0, phase: "theirs", note: "mine_review_requested・mine_ready_to_merge" },
    { id: "held", label: "待ち", col: 3, row: 2, phase: "theirs", note: "park・人の判断待ち" },
    { id: "gone", label: "merge・close", col: 4, row: 1, phase: "terminal" },
  ],
  edges: [
    { from: START, to: "mine", label: "同期", detail: "authored-prs.ts sync: classify と ball で毎回分類し直す" },
    { from: "mine", to: "job", label: "対応対象", detail: "authored-prs.ts authoredTargets（draft を除き、差分ゼロの検証を含む）" },
    { from: "job", to: "theirs", label: "ball を返す", detail: "queue.ts の check: status が mine_changes_requested でなくなった" },
    { from: "job", to: "held", label: "park・dispatch", detail: "authored-prs.ts park と gate を通した dispatch" },
    { from: "held", to: "job", bend: 30, label: "push・反応・回答・期限", detail: "authored-prs.ts isParked と isDispatched: head か activityKey が変わった（自動 park は別の CI 失敗でも解除）、人のコメントやレビュー、park の期限、HOLD 以外の回答" },
    { from: "theirs", to: "mine", bend: 70, label: "reviewer の指摘・CI 失敗", detail: "authored-prs.ts sync: 同じ head でも別の検査・実行の失敗は再分類" },
    { from: "theirs", to: "gone", label: "merge・close", detail: "authored-prs.ts check と sync、authored_auto_merge_app の auto merge" },
  ],
};
