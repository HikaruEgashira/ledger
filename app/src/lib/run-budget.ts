// Run-count and Claude-usage brakes applied before a queued job may start.
import * as store from "./store.ts";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { events } from "./runner.ts";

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
  /** Runner adapter name (runner.ts). */
  provider?: string;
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
    pendingHoldMs: num(cfg.ci_pending_hold_minutes, 120) * 60_000,
    activeHours: Number.isInteger(cfg.active_hours_start) && Number.isInteger(cfg.active_hours_end)
      ? { start: cfg.active_hours_start, end: cfg.active_hours_end, tz: cfg.active_hours_tz || "UTC" }
      : null,
  };
}

export const runsPath = (root: string) => join(root, "runs");

export function readRuns(root: string, now: number): RunRecord[] {
  return store.rows<RunRecord>(runsPath(root)).filter((r) => now - Date.parse(r.at) < DAY);
}

export function appendRun(root: string, r: RunRecord) {
  store.append(runsPath(root), r);
}

/** Usage the runner reported for this session: cost and model of its last result, turns summed over results. */
export function runUsage(output: string, sessionId?: string): { cost_usd?: number; turns?: number; model?: string } {
  let out: { cost_usd?: number; turns?: number; model?: string } = {};
  for (const e of events(output)) {
    if ((sessionId && e.session !== sessionId) || !e.usage) continue;
    out = e.usage.cost_usd !== undefined || e.usage.model ? { ...e.usage } : { turns: (out.turns ?? 0) + (e.usage.turns ?? 0) };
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
  // Brakes count runs of the same kind only: a judge that just finished is not a review to debounce.
  const key = (url: string, kind?: string) => `${kind ?? "review"}|${url}`;
  for (const r of runs) {
    const k = key(r.url, r.kind);
    if (r.event === "exit") {
      if (Date.parse(r.at) >= (exitAt.get(k) ?? 0)) exitClean.set(k, r.exit_code === 0);
      exitAt.set(k, Math.max(exitAt.get(k) ?? 0, Date.parse(r.at)));
    } else (byUrl.get(k) ?? byUrl.set(k, []).get(k)!).push(r);
  }
  return (job) => {
    if (job.nudge_session) return null;
    const k = key(job.url, job.kind);
    const mine = byUrl.get(k) ?? [];
    const latest = mine.reduce<RunRecord | undefined>((a, r) => (!a || r.at > a.at ? r : a), undefined);
    // A human event since the last start (mention, new request, reply, answer) jumps every brake: someone is waiting.
    if (job.trigger && (latest ? latest.trigger !== undefined && latest.trigger !== job.trigger : true)) return null;
    // Off hours the host stays up for human events only.
    if (!inActiveHours(policy.activeHours, now)) return "off_hours";
    // A review waits for CI to settle: the outcome, not each pending step, is what it judges.
    if (!job.kind && /\|ci:.*pending/.test(job.updated) && now - Date.parse(job.enqueued_at) < policy.pendingHoldMs) return "ci_pending";
    if (mine.filter((r) => now - Date.parse(r.at) < policy.burstWindowMs).length >= policy.burstRunsPerUrl) return "burst_cap";
    const last = mine.reduce((m, r) => Math.max(m, Date.parse(r.at)), 0);
    const sameHead = mine.some((r) => Date.parse(r.at) === last && r.head === job.head);
    const exited = exitAt.get(k) ?? 0;
    if (sameHead && exited >= last && now - exited < policy.debounceMs) return "debounce";
    // A clean exit on the same inputs reaches the same hold again: wait for the PR or CI to move.
    // An unrequested review answers no one: comments or peers' reviews only move updatedAt, so head + CI is its input.
    const inputs = (u: string) => (!job.kind && !job.requested ? u.slice(u.indexOf("|")) : u);
    const unchanged = latest?.head === job.head && latest.updated !== undefined && inputs(latest.updated) === inputs(job.updated);
    // Each further start on the same inputs doubles the hold (1×, 2×, 4×… capped at 16×): hourly reruns reached the same verdict.
    let streak = 0;
    for (const r of [...mine].sort((a, b) => (a.at < b.at ? 1 : -1))) {
      if (r.head !== job.head || r.updated === undefined || inputs(r.updated) !== inputs(job.updated)) break;
      streak++;
    }
    const hold = policy.unchangedMs * Math.min(16, 2 ** Math.max(0, streak - 1));
    if (unchanged && exited >= last && exitClean.get(k) && now - exited < hold) return "unchanged";
    return null;
  };
}
