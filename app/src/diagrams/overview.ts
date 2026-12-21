// The end-to-end flow in the README.
import type { Spec } from "./render.ts";

export const overview: Spec = {
  title: "全体フロー",
  phases: [
    { id: "intake", label: "受け取る", fill: "#eef2ff" },
    { id: "core", label: "台帳と queue", fill: "#ecfdf5" },
    { id: "agent", label: "agent", fill: "#fff7ed" },
    { id: "human", label: "人", fill: "#fdf2f8" },
    { id: "done", label: "完了", fill: "#f1f5f9" },
  ],
  nodes: [
    { id: "rr", label: "自分宛てのレビュー依頼", col: 0, row: 0, phase: "intake" },
    { id: "own", label: "自分の PR", col: 0, row: 1, phase: "intake" },
    { id: "sj", label: "業務ツールのスレッド / チケット\n（MCP 経由）", col: 0, row: 2, phase: "intake" },
    { id: "ledger", label: "台帳", col: 1, row: 1, phase: "core", shape: "store" },
    { id: "queue", label: "queue", col: 2, row: 1, phase: "core" },
    { id: "worker", label: "agent が処理", col: 3, row: 1, phase: "agent" },
    { id: "wait", label: "相手の番\n（期限で再確認）", col: 4, row: 0, phase: "agent" },
    { id: "human", label: "判断を依頼\n（Web / GitHub Issue）", col: 4, row: 2, phase: "human" },
    { id: "done", label: "完了", col: 5, row: 1, phase: "done" },
  ],
  groups: [{ id: "intake", label: "受け取る", members: ["rr", "own", "sj"] }],
  edges: [
    { from: "intake", to: "ledger", label: "" },
    { from: "ledger", to: "queue", label: "" },
    { from: "queue", to: "worker", label: "" },
    { from: "worker", to: "wait", label: "自分の番が終わった" },
    { from: "worker", to: "human", label: "人の判断が必要", bend: -22 },
    { from: "human", to: "worker", label: "回答", bend: -22 },
    { from: "wait", to: "queue", label: "相手が動いた", bend: 30 },
    { from: "worker", to: "done", label: "" },
  ],
};
