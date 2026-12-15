// Run-count and Claude-usage brakes applied before a queued job may start.
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface RunRecord {
  decision?: { at: string; by: "human" | "auto" };
  origin?: import("../security-escalations.ts").OriginCheck;
  launch?: { profile_selected: boolean | null; deny_list_present: boolean | null; runner_configured: boolean };
  /** start: a worker launched (counts against per-URL limits). exit: its usage (counts against the budget). */
  event: "start" | "exit";
  at: string;
  url: string;
  head?: string;
  /** The job's `updated` key (activity + CI outcome) at start: same head and key means the run saw the same inputs. */
  updated?: string;
  /** Signature of the human events (requests, mentions, replies, answers) the run was started for. */
  trigger?: string;
  kind?: string;
  session_id?: string;
  model?: string;
  exit_code?: number | null;
  cost_usd?: number;
  turns?: number;
}

export interface RunPolicy {
  /** Minimum gap from a run's exit to the next start on the same URL and head. 10 min: restarts after an exit had a median gap of 9 min (12/4-12/9); 10 defers 24% of starts by 5.8 min on average, 30 only reaches 32% at 23 min. */
  debounceMs: number;
  /** After a clean exit, no restart on unchanged inputs (head and `updated`) for this long. 60 min: 41% of review spend on 12/9-12/10 reran unchanged inputs 10-15 min apart and reached the same hold. */
  unchangedMs: number;
  /** Starts allowed per URL within one burst window; reaching it locks the URL until its oldest start leaves the window. */
  burstRunsPerUrl: number;
  /** Length of the burst window. 4 h: a runaway loop is stopped within hours, and a day's legitimate work is not locked out until tomorrow. */
  burstWindowMs: number;
  /** Claude spend (USD, as the CLI reports it) allowed in the trailing 24 hours; 0 disables the brake. */
  dailyUsd: number;
  /** A CI still pending may hold a review start at most this long after the key appeared. */
  pendingHoldMs: number;
  /** Outside these hours only human events start runs; null means always on. */
  activeHours: { start: number; end: number; tz: string } | null;
}

const DAY = 24 * 60 * 60_000;

export function runPolicy(cfg: Record<string, any>): RunPolicy {
  const num = (v: unknown, d: number) => (typeof v === "number" && v >= 0 ? v : d);
  return {
    debounceMs: num(cfg.run_debounce_minutes, 10) * 60_000,
    unchangedMs: num(cfg.run_unchanged_minutes, 60) * 60_000,
    burstRunsPerUrl: num(cfg.run_burst_per_url, 3),
    burstWindowMs: num(cfg.run_burst_hours, 4) * 3_600_000,
    dailyUsd: num(cfg.claude_daily_usd, 0),
    pendingHoldMs: num(cfg.ci_pending_hold_minutes, 120) * 60_000,
    activeHours: Number.isInteger(cfg.active_hours_start) && Number.isInteger(cfg.active_hours_end)
      ? { start: cfg.active_hours_start, end: cfg.active_hours_end, tz: cfg.active_hours_tz || "UTC" }
      : null,
  };
}

export const runsPath = (root: string) => join(root, "logs/runs.jsonl");

export function readRuns(root: string, now: number): RunRecord[] {
  let text = "";
  try {
    text = readFileSync(runsPath(root), "utf8");
  } catch {
    return [];
  }
  const out: RunRecord[] = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    try {
      const r = JSON.parse(line) as RunRecord;
      if (now - Date.parse(r.at) < DAY) out.push(r);
    } catch {}
  }
  return out;
}

export function appendRun(root: string, r: RunRecord) {
  mkdirSync(dirname(runsPath(root)), { recursive: true });
  appendFileSync(runsPath(root), JSON.stringify(r) + "\n");
}

/** The CLI's final result line for `sessionId` in stream-json output: cost and turns of that run. */
export function runUsage(output: string, sessionId: string): { cost_usd?: number; turns?: number; model?: string } {
  let out: { cost_usd?: number; turns?: number; model?: string } = {};
  for (const line of output.split("\n")) {
    if (!line.includes('"type":"result"') || !line.includes(sessionId)) continue;
    try {
      const r = JSON.parse(line);
      if (r.type !== "result" || r.session_id !== sessionId) continue;
      out = { cost_usd: r.total_cost_usd ?? undefined, turns: r.num_turns ?? undefined, model: Object.keys(r.modelUsage ?? {}).join(",") || undefined };
    } catch {}
  }
  return out;
}

export function inActiveHours(h: RunPolicy["activeHours"], now: number): boolean {
  if (!h) return true;
  const hour = Number(new Intl.DateTimeFormat("en-US", { timeZone: h.tz, hour: "numeric", hourCycle: "h23" }).format(now));
  return hour >= h.start && hour < h.end;
}

export interface Gate {
  /** Why the job must not start now, or null. */
  (job: { url: string; head: string; updated: string; enqueued_at: string; kind?: string; requested?: boolean; nudge_session?: string; trigger?: string }): string | null;
}

/** Start gate over the trailing 24 hours of starts. A nudge resume continues an existing run and is not a new start. */
export function runGate(runs: RunRecord[], policy: RunPolicy, now: number): Gate {
  const byUrl = new Map<string, RunRecord[]>();
  const exitAt = new Map<string, number>();
  const exitClean = new Map<string, boolean>();
  let spent = 0;
  for (const r of runs) {
    if (r.event === "exit") {
      spent += r.cost_usd ?? 0;
      if (Date.parse(r.at) >= (exitAt.get(r.url) ?? 0)) exitClean.set(r.url, r.exit_code === 0);
      exitAt.set(r.url, Math.max(exitAt.get(r.url) ?? 0, Date.parse(r.at)));
    } else (byUrl.get(r.url) ?? byUrl.set(r.url, []).get(r.url)!).push(r);
  }
  const overBudget = policy.dailyUsd > 0 && spent >= policy.dailyUsd;
  return (job) => {
    if (job.nudge_session) return null;
    const mine = byUrl.get(job.url) ?? [];
    const latest = mine.reduce<RunRecord | undefined>((a, r) => (!a || r.at > a.at ? r : a), undefined);
    // A human event since the last start (mention, new request, reply, answer) jumps every brake: someone is waiting.
    if (job.trigger && (latest ? latest.trigger !== undefined && latest.trigger !== job.trigger : true)) return null;
    // Off hours the host stays up for human events only.
    if (!inActiveHours(policy.activeHours, now)) return "off_hours";
    // Over the day's Claude budget only a review someone asked me for may start.
    if (overBudget && !(job.requested && !job.kind)) return "claude_budget";
    // A review waits for CI to settle: the outcome, not each pending step, is what it judges.
    if (!job.kind && /\|ci:.*pending/.test(job.updated) && now - Date.parse(job.enqueued_at) < policy.pendingHoldMs) return "ci_pending";
    if (mine.filter((r) => now - Date.parse(r.at) < policy.burstWindowMs).length >= policy.burstRunsPerUrl) return "burst_cap";
    const last = mine.reduce((m, r) => Math.max(m, Date.parse(r.at)), 0);
    const sameHead = mine.some((r) => Date.parse(r.at) === last && r.head === job.head);
    const exited = exitAt.get(job.url) ?? 0;
    if (sameHead && exited >= last && now - exited < policy.debounceMs) return "debounce";
    // A clean exit on the same inputs reaches the same hold again: wait for the PR or CI to move.
    // An unrequested review answers no one: comments or peers' reviews only move updatedAt, so head + CI is its input.
    const inputs = (u: string) => (!job.kind && !job.requested ? u.slice(u.indexOf("|")) : u);
    const unchanged = latest?.head === job.head && latest.updated !== undefined && inputs(latest.updated) === inputs(job.updated);
    if (unchanged && exited >= last && exitClean.get(job.url) && now - exited < policy.unchangedMs) return "unchanged";
    return null;
  };
}
