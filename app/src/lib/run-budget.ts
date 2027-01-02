// Run-count and Claude-usage brakes applied before a queued job may start.
import { startHold, unchangedHold, type HoldUntil, type RunBrake, type StartHold } from "../../../packages/core/src/start.ts";
import * as store from "./store.ts";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { events } from "./runner.ts";

export interface RunRecord {
  delivery_backlog?: boolean;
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
  };
}

/** Start policy learned by replay (dream.ts), per kind. */
export type LearnedPolicy = Record<string, Partial<Pick<RunPolicy, "debounceMs" | "unchangedMs" | "burstRunsPerUrl" | "burstWindowMs">>>;
/** Each learnable value: the config key that fixes it, and the range a learned one must stay in. */
export const LEARNABLE = {
  debounceMs: ["run_debounce_minutes", 0, 6 * 3_600_000],
  unchangedMs: ["run_unchanged_minutes", 0, DAY],
  burstRunsPerUrl: ["run_burst_per_url", 1, 50],
  burstWindowMs: ["run_burst_hours", 3_600_000, DAY],
} as const;
export const POLICY_KINDS = ["review", "authored", "task", "judge"];
/** Throws on anything but known kinds and in-range values. */
export function parseLearned(v: unknown): LearnedPolicy {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("a policy is an object of kinds");
  for (const [kind, o] of Object.entries(v)) {
    if (!POLICY_KINDS.includes(kind) || !o || typeof o !== "object") throw new Error(`unknown kind: ${kind}`);
    for (const [k, x] of Object.entries(o)) {
      const rule = Object.hasOwn(LEARNABLE, k) ? LEARNABLE[k as keyof typeof LEARNABLE] : null;
      if (!rule || !Number.isInteger(x) || (x as number) < rule[1] || (x as number) > rule[2]) throw new Error(`${kind}.${k} must be a known value in its range: ${x}`);
    }
  }
  return v as LearnedPolicy;
}
export const learnedPolicyPath = (root: string) => join(root, "run_policy");
export const readLearnedPolicy = (root: string): LearnedPolicy => store.doc<{ policy?: LearnedPolicy }>(learnedPolicyPath(root), {}).policy ?? {};
/** The policy of each kind: a value set in config.toml, else the learned one, else the default. */
export function policyFor(cfg: Record<string, any>, learned: LearnedPolicy = {}): (kind?: string) => RunPolicy {
  const base = runPolicy(cfg);
  return (kind = "review") => ({ ...base, ...Object.fromEntries(Object.entries(learned[kind] ?? {}).filter(([k]) => typeof cfg[LEARNABLE[k as keyof typeof LEARNABLE]?.[0]] !== "number")) });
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

type GateJob = { url: string; head: string; updated: string; enqueued_at: string; kind?: string; requested?: boolean; nudge_session?: string; trigger?: string };
/** Until when each run brake holds, and what lifts them (packages/core/src/start.ts). */
export type Brakes = { until: HoldUntil<RunBrake>; nudge: boolean; trigger: boolean };
export const NO_HOLD: HoldUntil<StartHold> = { backoff: 0, delivery_backlog: 0, deny_list: 0, preflight: 0, provider_pause: 0, ci_pending: 0, burst_cap: 0, debounce: 0, unchanged: 0 };
/** Why the job must not start now by its run brakes alone, or null. */
export const runGate = (runs: RunRecord[], policy: RunPolicy | ((kind?: string) => RunPolicy), now: number) => {
  const brakes = runBrakes(runs, policy, now);
  return (job: GateJob): StartHold | null => {
    const b = brakes(job);
    return startHold({ ...b, until: { ...NO_HOLD, ...b.until } }, now);
  };
};

/** Run brakes over the trailing 24 hours of starts. A nudge resume continues an existing run and is not a new start. */
export function runBrakes(runs: RunRecord[], policies: RunPolicy | ((kind?: string) => RunPolicy), now: number): (job: GateJob) => Brakes {
  const byUrl = new Map<string, RunRecord[]>();
  const exitAt = new Map<string, number>();
  const exitClean = new Map<string, boolean>();
  // A clean exit without usage, still under the id given at start: the pre-check settled the item before any worker ran.
  const idle = new Set(runs.filter((r) => r.event === "exit" && r.exit_code === 0 && r.turns === undefined && r.cost_usd === undefined && r.model === undefined).map((r) => r.session_id));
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
    const policy = typeof policies === "function" ? policies(job.kind) : policies;
    const k = key(job.url, job.kind);
    const mine = byUrl.get(k) ?? [];
    const latest = mine.reduce<RunRecord | undefined>((a, r) => (!a || r.at > a.at ? r : a), undefined);
    const until: HoldUntil<RunBrake> = { ci_pending: 0, burst_cap: 0, debounce: 0, unchanged: 0 };
    // ciKey lists failures first. Only pending checks without a failure warrant a CI hold.
    if (!job.kind && job.updated.slice(job.updated.indexOf("|")) === "|ci:pending") until.ci_pending = Date.parse(job.enqueued_at) + policy.pendingHoldMs;
    // A human event since the last start (mention, new request, reply, answer) lifts the brakes below: someone is waiting.
    const trigger = !!job.trigger && latest?.trigger !== job.trigger &&
      (!latest || latest.trigger !== undefined || (!!job.requested && (!job.kind || job.kind === "judge")));
    // The cap is reached until the oldest of the newest `burstRunsPerUrl` starts leaves the window.
    const counted = mine.filter((r) => !(r.session_id && idle.has(r.session_id))).map((r) => Date.parse(r.at)).sort((a, b) => b - a);
    if (policy.burstRunsPerUrl <= 0) until.burst_cap = Infinity;
    else if (counted.length >= policy.burstRunsPerUrl) until.burst_cap = counted[Math.ceil(policy.burstRunsPerUrl) - 1]! + policy.burstWindowMs;
    const last = mine.reduce((m, r) => Math.max(m, Date.parse(r.at)), 0);
    const sameHead = mine.some((r) => Date.parse(r.at) === last && r.head === job.head);
    const exited = exitAt.get(k) ?? 0;
    if (sameHead && exited >= last) until.debounce = exited + policy.debounceMs;
    // A clean exit on the same inputs reaches the same hold again: wait for the PR or CI to move.
    // An unrequested review answers no one: comments or peers' reviews only move updatedAt, so head + CI is its input.
    const inputs = (u: string) => (!job.kind && !job.requested ? u.slice(u.indexOf("|")) : u);
    const unchanged = latest?.head === job.head && latest.updated !== undefined && inputs(latest.updated) === inputs(job.updated);
    let streak = 0;
    for (const r of [...mine].sort((a, b) => (a.at < b.at ? 1 : -1))) {
      if (r.head !== job.head || r.updated === undefined || inputs(r.updated) !== inputs(job.updated)) break;
      streak++;
    }
    // A start whose exit was never recorded (worker killed) still saw these inputs: hold from it instead of dropping the brake.
    if (unchanged && exitClean.get(k)) until.unchanged = Math.max(exited, last) + unchangedHold(policy.unchangedMs, streak);
    return { until, nudge: !!job.nudge_session, trigger };
  };
}
