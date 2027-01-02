import type { Card } from "./dashboard.ts";
import type { Level, LogEntry } from "./logfilter.ts";

export type StepState = "done" | "current" | "blocked" | "pending";
export interface Plan {
  steps: { label: string; state: StepState }[];
  progress: number;
}
export interface Report {
  ts: string;
  text: string;
  level: Level;
}

export { ledgerPlan as plan } from "@hikae/ledger-core/dashboard";

const MILESTONES: [keyof Card, string][] = [
  ["added_at", "台帳に追加"],
  ["changes_requested_at", "修正依頼"],
  ["approved_at", "承認"],
  ["merged_at", "マージ"],
  ["completed_at", "完了"],
];

const EVENT: Record<string, string> = {
  QUEUE_STARTED: "ワーカー開始",
  QUEUE_DONE: "ワーカー終了",
  QUEUE_FAILED: "ワーカー失敗",
  HEAD_CHANGED: "新しいコミット",
  BASE_CHANGED: "ベースブランチ更新",
  PR_UPDATED: "PR 更新",
  AUTO_DECIDED: "自動判断",
  MERGED: "マージ",
  CLOSED: "クローズ",
  CI_FAILED: "CI 失敗",
  CI_INVALIDATED_DECISION: "CI の変化で判断を無効化",
  CHANGES_REQUESTED: "修正依頼",
  REQUEST_ADDED: "レビュー依頼",
  REQUEST_REMOVED: "レビュー依頼取り消し",
  REQUEST_UPDATED: "レビュー依頼更新",
  DISMISSED_REVIEW_ADDED: "レビュー却下",
  SYNC_DEFERRED: "同期延期",
  SYNC_FAILED: "同期失敗",
  SYNC_HALTED: "同期停止",
  RATE_LIMITED: "レート制限",
};
const short = (v: unknown) => (typeof v === "string" && /^[0-9a-f]{12,}$/.test(v) ? v.slice(0, 7) : v);
const KEY: Record<string, string> = { exit_code: "終了コード", head_sha: "head", base_sha: "base", merge_sha: "merge", attempt: "試行", choice: "選択", error: "エラー", checks: "チェック" };
const SKIP = new Set(["event", "url", "at", "precedent"]);

// JSON log lines become "Event · key value"; plain text loses the item's own URL.
export function humanize(msg: string, url: string): string {
  const line = msg.trim();
  if (line.startsWith("{")) {
    try {
      const d = JSON.parse(line) as Record<string, unknown>;
      const name = typeof d.event === "string" ? (EVENT[d.event] ?? d.event.toLowerCase().replaceAll("_", " ")) : "";
      const rest = Object.entries(d)
        .filter(([k, v]) => !SKIP.has(k) && v !== null && v !== "" && !(k === "exit_code" && v === 0))
        .map(([k, v]) => `${KEY[k] ?? k.replaceAll("_", " ")} ${typeof v === "object" ? JSON.stringify(v) : short(v)}`);
      return [name, ...rest].filter(Boolean).join(" · ");
    } catch {}
  }
  return line.split("\n")[0].split(url).join("").replace(/\s+/g, " ").trim().slice(0, 200);
}

// Ledger milestones plus log lines that mention the item, newest first.
export function reports(r: Card, logs: LogEntry[], key: (url: string) => string = (u) => u, limit = 50): Report[] {
  const out: Report[] = [];
  for (const [k, text] of MILESTONES) {
    const ts = r[k];
    if (typeof ts === "string" && ts) out.push({ ts, text, level: "info" });
  }
  const id = key(r.url);
  for (const e of logs)
    if (e.ts && e.links.some((u) => key(u) === id)) out.push({ ts: e.ts, text: humanize(e.msg, r.url), level: e.level });
  return out.sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts)).slice(0, limit);
}
