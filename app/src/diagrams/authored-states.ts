// State of a PR I authored (docs/state-machines.md). The status is recomputed from live GitHub on every sync,
// so the edges that matter are the job and the human overlays around mine_changes_requested.
import type { Spec } from "./render.ts";

const START = "[start]";
const BALL = "ball";

export const authoredStates: Spec = {
  title: "自分が作者の PR",
  hint: "辺にカーソルを当てると遷移を起こすコードが出ます",
  phases: [
    { id: "ball", label: "同期で毎回分類", fill: "#ecfdf5" },
    { id: "agent", label: "agent", fill: "#fff7ed" },
    { id: "human", label: "人", fill: "#fdf2f8" },
    { id: "terminal", label: "台帳から外れる", fill: "#f1f5f9" },
    { id: "start", label: "", fill: "#1f2937" },
  ],
  nodes: [
    { id: START, col: 0, row: 2, phase: "start", shape: "start" },
    { id: "mine_review_requested", col: 1, row: 1, phase: "ball", note: "waiting_ci・review_requested・blocked" },
    { id: "mine_changes_requested", col: 1, row: 2, phase: "ball", note: "draft・conflicting・ci_failed・re_request・needs_reviewer" },
    { id: "mine_ready_to_merge", col: 1, row: 3, phase: "ball", note: "mergeable" },
    { id: "job", label: "respond job", col: 2, row: 2, phase: "agent", note: "draft 以外" },
    { id: "parked", col: 3, row: 0, phase: "agent", note: "head と activity が同じ間" },
    { id: "dispatched", label: "人の判断待ち", col: 3, row: 4, phase: "human", note: "head が同じ間" },
    { id: "removed", label: "merge・close", col: 4, row: 2, phase: "terminal" },
  ],
  groups: [{ id: BALL, label: "reason から status を毎回決め直す", members: ["mine_review_requested", "mine_changes_requested", "mine_ready_to_merge"] }],
  edges: [
    { from: START, to: "mine_changes_requested", label: "同期で取り込む", detail: "authored-prs.ts sync、toRow: classify と ball" },
    { from: "mine_changes_requested", to: "job", label: "authoredTargets", detail: "authored-prs.ts authoredTargets: dispatched でも parked でもない" },
    { from: "job", to: "mine_review_requested", bend: -30, label: "ball を返した", detail: "queue.ts の check: status が mine_changes_requested でなくなった" },
    { from: "job", to: "job", label: "still-mine で再試行", detail: "core reconcile.ts: backoff 10 分、3 回目は escalate runner" },
    { from: "job", to: "parked", label: "park", detail: "authored-prs.ts park" },
    { from: "job", to: "dispatched", label: "dispatch・escalateStuck", detail: "authored-prs.ts dispatch と escalateStuck: job が尽きた head" },
    { from: "parked", to: "job", bend: 40, label: "push・reviewer の動き", detail: "authored-prs.ts isParked: head か activityKey が変わった" },
    { from: "dispatched", to: "job", bend: -40, label: "回答・push", detail: "authored-prs.ts decide: HOLD 以外は dispatch を外して再投入。push でも外れる" },
    { from: "dispatched", to: "parked", label: "HOLD", detail: "authored-prs.ts decide が park を呼ぶ" },
    { from: "dispatched", to: "removed", label: "CLOSE", detail: "server.ts: gh pr close のあと decide" },
    { from: "mine_ready_to_merge", to: "removed", bend: 20, label: "auto merge", detail: "server.ts と authored-prs.ts merge: authored_auto_merge_app があるとき" },
    { from: BALL, to: "removed", bend: -30, label: "merge・close を検知", detail: "authored-prs.ts check と sync: OPEN でない行を外す" },
  ],
};
