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

const REVIEW = ["Review", "Approve", "Merge", "Release", "Monitor"];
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
const AUTHORED = ["Open", "Review", "Respond", "Merge"];
const AUTHORED_AT: Record<string, number> = { mine_review_requested: 1, mine_changes_requested: 2, mine_ready_to_merge: 3, closed: 4 };
const TASK = ["Intake", "Work", "Done"];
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
  ["added_at", "Added to ledger"],
  ["changes_requested_at", "Changes requested"],
  ["approved_at", "Approved"],
  ["merged_at", "Merged"],
  ["completed_at", "Completed"],
];

const EVENT: Record<string, string> = {
  QUEUE_STARTED: "Worker started",
  QUEUE_DONE: "Worker finished",
  QUEUE_FAILED: "Worker failed",
  HEAD_CHANGED: "New commits pushed",
  BASE_CHANGED: "Base branch moved",
  PR_UPDATED: "PR updated",
  AUTO_DECIDED: "Auto-decided",
  MERGED: "Merged",
  CLOSED: "Closed",
  CI_FAILED: "CI failed",
  CI_INVALIDATED_DECISION: "CI change invalidated the decision",
  CHANGES_REQUESTED: "Changes requested",
  REQUEST_ADDED: "Review requested",
  REQUEST_REMOVED: "Review request removed",
  REQUEST_UPDATED: "Review request updated",
  DISMISSED_REVIEW_ADDED: "Review dismissed",
  SYNC_DEFERRED: "Sync deferred",
  SYNC_FAILED: "Sync failed",
  SYNC_HALTED: "Sync halted",
  RATE_LIMITED: "Rate limited",
};
const short = (v: unknown) => (typeof v === "string" && /^[0-9a-f]{12,}$/.test(v) ? v.slice(0, 7) : v);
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
        .map(([k, v]) => `${k.replaceAll("_", " ")} ${typeof v === "object" ? JSON.stringify(v) : short(v)}`);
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
