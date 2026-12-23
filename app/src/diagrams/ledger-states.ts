// How the ledger's items move and hand work to each other (docs/state-machines.md).
import type { Spec } from "./render.ts";

const TASK = "task";
const JOB = "queue_job";
const PR = "prs";

export const ledgerStates: Spec = {
  title: "台帳全体の状態遷移",
  hint: "辺にカーソルを当てると遷移を起こすコードが出ます",
  phases: [
    { id: "task", label: "業務ツールのタスク", fill: "#eef2ff" },
    { id: "pr", label: "PR", fill: "#ecfdf5" },
    { id: "job", label: "queue job", fill: "#fff7ed" },
    { id: "human", label: "人", fill: "#fdf2f8" },
    { id: "terminal", label: "終端", fill: "#f1f5f9" },
  ],
  nodes: [
    { id: "triage", col: 0, row: 1, phase: "task" },
    { id: "mine", col: 1, row: 1, phase: "task" },
    { id: "theirs", col: 2, row: 0, phase: "task", note: "follow-up 2 日" },
    { id: "human", label: "human", col: 2, row: 2, phase: "human", note: "2〜16 日間隔で再確認" },
    { id: "task_done", label: "done", col: 3, row: 1, phase: "terminal" },
    { id: "review_row", label: "レビュー行", col: 1, row: 4, phase: "pr", note: "レビュー行の図を参照" },
    { id: "authored", label: "自分が作者の PR", col: 2, row: 4, phase: "pr", note: "作者 PR の図を参照" },
    { id: "waiting", col: 0, row: 6, phase: "job" },
    { id: "running", col: 1, row: 6, phase: "job" },
    { id: "job_done", label: "done", col: 2, row: 6, phase: "job" },
    { id: "exhausted", col: 1, row: 7, phase: "job" },
    { id: "escalate", label: "escalate runner", col: 2, row: 7, phase: "job", note: "強いモデル" },
  ],
  groups: [
    { id: TASK, label: "タスクの ball", members: ["triage", "mine", "theirs", "human", "task_done"] },
    { id: PR, label: "PR の台帳", members: ["review_row", "authored"] },
    { id: JOB, label: "queue job", members: ["waiting", "running", "job_done", "exhausted", "escalate"] },
  ],
  edges: [
    { from: "triage", to: "mine", label: "worker の triage", detail: "skills/respond-tasks" },
    { from: "mine", to: "theirs", label: "record", detail: "tasks.ts: 返信して相手の番、follow-up を付ける" },
    { from: "theirs", to: "mine", bend: 26, label: "相手が動いた・期限", detail: "tasks.ts sync と taskTargets" },
    { from: "mine", to: "human", label: "dispatch", detail: "tasks.ts: 人にしか決められない質問" },
    { from: "human", to: "mine", bend: 26, label: "回答", detail: "tasks.ts decideTask と decide-gh.ts、auto-decide.ts" },
    { from: "human", to: "task_done", label: "根拠を記録", detail: "tasks.ts record done: 解決の証拠か終了の判断理由。回数で終了しない" },
    { from: "mine", to: "task_done", label: "record done", detail: "skills/respond-tasks" },
    { from: "theirs", to: "task_done", label: "解決", detail: "tasks.ts: sync の done、関連する apply・レビュー・返信の確認を保持" },
    { from: "mine", to: "review_row", label: "PR を台帳へ", detail: "tasks.ts review と task-reviews.ts askReviews: queued で作るか戻す" },
    { from: "review_row", to: "mine", bend: -90, label: "全 PR が決着", detail: "tasks.ts settleReviews: 全件が確認済みの承認・修正要求・merge・close。CI 待ちとエラーは追跡を継続" },
    { from: TASK, to: "waiting", bend: -60, label: "triage・mine・回答・期限", detail: "tasks.ts taskTargets" },
    { from: PR, to: "waiting", label: "queued・mine_changes_requested", detail: "queue.ts targets と authoredTargets、照合後の deliveryTargets。未復旧のエラーは同期または errorTargets で調査" },
    { from: "waiting", to: "running", label: "期限・並列枠", detail: "queue.ts: rate limit の pause 中は始めない" },
    { from: "running", to: "job_done", label: "check 合格", detail: "core reconcile.ts" },
    { from: "running", to: "waiting", bend: 30, label: "失敗・rate limit", detail: "core reconcile.ts: backoff 10 分、rate limit と auth 不可は試行に数えない" },
    { from: "running", to: "exhausted", label: "3 回失敗", detail: "core reconcile.ts MAX_ATTEMPTS" },
    { from: "exhausted", to: "waiting", label: "他の job が成功", detail: "queue.ts: revivals" },
    { from: "running", to: "escalate", label: "最後の試行・引き継ぎ", detail: "queue.ts escalated: attempts が上限か ai_escalations の hand-off" },
    { from: "job_done", to: "waiting", bend: 60, label: "再依頼・やり直し", detail: "core reconcile.ts" },
  ],
};
