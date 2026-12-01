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

const REVIEW = ["レビュー", "承認", "マージ", "リリース", "監視"];
// Status → index of the step in progress; past the end means everything is done.
const REVIEW_AT: Record<string, number> = {
  ready_to_approve: 1,
  approval_pending_verification: 1,
  approved: 2,
  merged_waiting_release: 3,
  release_in_progress: 3,
  delivery_abandoned: 3,
  post_release_monitoring: 4,
  recovering: 4,
  recovered_monitoring: 4,
  completed: 5,
  closed: 5,
};
const AUTHORED = ["作成", "レビュー待ち", "対応", "マージ"];
const AUTHORED_AT: Record<string, number> = { mine_review_requested: 1, mine_changes_requested: 2, mine_ready_to_merge: 3, closed: 4 };
const TASK = ["受付", "作業", "完了"];
const BLOCKED = new Set(["changes_requested", "human_required", "error", "recovering", "delivery_abandoned"]);

function current(r: Card): { labels: string[]; at: number } {
  if (r.kind === "authored") return { labels: AUTHORED, at: r.merged_at ? 4 : (AUTHORED_AT[r.status] ?? 1) };
  if (r.kind === "review" || r.status in REVIEW_AT || r.pr_number) return { labels: REVIEW, at: REVIEW_AT[r.status] ?? 0 };
  return { labels: TASK, at: r.completed_at || r.status === "closed" ? 3 : 1 };
}

export function plan(r: Card): Plan {
  const { labels, at } = current(r);
  const steps = labels.map((label, i) => ({
    label,
    state: (i < at ? "done" : i > at ? "pending" : BLOCKED.has(r.status) ? "blocked" : "current") as StepState,
  }));
  return { steps, progress: Math.round((Math.min(at, labels.length) / labels.length) * 100) };
}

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
      if (d.event === "ITEM_NOTE" && typeof d.summary === "string") return `${d.source} · ${d.summary}`;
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
  // A task's linked items (other sources, PRs) are the same request: their events belong on this timeline too.
  const ids = new Set([r.url, ...(r.links ?? [])].map(key));
  for (const e of logs)
    if (e.ts && e.links.some((u) => ids.has(key(u)))) out.push({ ts: e.ts, text: humanize(e.msg, r.url), level: e.level });
  return out.sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts)).slice(0, limit);
}
