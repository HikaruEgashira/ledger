// Periodic jobs run by serve itself instead of one launchd agent each: syncs, pollers and the retro (every N worker runs).
// Built-in jobs are listed here; config [jobs.<name>] overrides one (every_seconds, at_hour, every_runs, active_hours_only, enabled)
// and a [jobs.<name>] with a `cmd` and no built-in of that name adds a new one. Output goes to logs/<log>.log / .error.log.
import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import * as store from "./lib/store.ts";
import { join } from "node:path";

export interface Job {
  name: string;
  /** argv; a leading "bun:" entry runs that repo-relative script with this bun. */
  cmd: string[];
  /** Run every this many ms, or once a day at this local hour. */
  everyMs?: number;
  atHour?: number;
  /** Or after this many worker runs (queue starts) since its last start. */
  everyRuns?: number;
  /** Skip outside config active_hours_start..active_hours_end. */
  activeHoursOnly?: boolean;
  /** Log file stem under logs/. */
  log: string;
}

const MIN = 60_000;
/** The retro improves every other worker, so it runs on their volume, not the clock (user decision, 2026-12-16). */
export const RETRO_EVERY_RUNS = 100;
/** The jobs one launchd agent each used to run (launchd/*.plist.in before 2026-12-15), same commands, cadence and logs. */
export function builtins(cfg: Record<string, any>): Job[] {
  return [
    { name: "request-sync", cmd: ["bun:app/src/review-requests.ts", "sync-ledger"], everyMs: 10 * MIN, activeHoursOnly: true, log: "review-request-sync" },
    { name: "direct-sync", cmd: ["bun:app/src/review-requests.ts", "sync-direct"], everyMs: MIN, log: "review-direct-sync" },
    { name: "mention-sync", cmd: ["bun:app/src/tasks.ts", "sync", "--phase", "mention"], everyMs: MIN, log: "review-mention-sync" },
    { name: "task-sync", cmd: ["bun:app/src/tasks.ts", "sync"], everyMs: 10 * MIN, activeHoursOnly: true, log: "review-task-sync" },
    { name: "team-poller", cmd: ["bun:app/src/review-poller.ts"], everyMs: MIN, activeHoursOnly: true, log: "review-team-poller" },
    { name: "decide-gh", cmd: ["bun:app/src/decide-gh.ts", "sync"], everyMs: MIN, activeHoursOnly: true, log: "review-decide-gh" },
    { name: "retro", cmd: ["/bin/zsh", "scripts/daily-retro.sh"], everyRuns: RETRO_EVERY_RUNS, log: "review-retro" },
  ];
}

/** Built-ins with config [jobs.<name>] applied; `enabled = false` (or legacy disabled_jobs "review-<name>") drops one. */
export function jobs(cfg: Record<string, any>): Job[] {
  const over: Record<string, any> = cfg.jobs && typeof cfg.jobs === "object" ? cfg.jobs : {};
  const disabled = new Set<string>(Array.isArray(cfg.disabled_jobs) ? cfg.disabled_jobs : []);
  const base = builtins(cfg);
  const extra = Object.entries(over)
    .filter(([name, o]) => !base.some((b) => b.name === name) && Array.isArray(o?.cmd) && o.cmd.every((x: unknown) => typeof x === "string"))
    .map(([name, o]): Job => ({ name, cmd: o.cmd, log: `job-${name}` }));
  return [...base, ...extra].flatMap((j) => {
    const o = over[j.name] ?? {};
    if (o.enabled === false || disabled.has(`review-${j.name}`)) return [];
    const every = typeof o.every_seconds === "number" && o.every_seconds > 0 ? o.every_seconds * 1000 : undefined;
    const at = Number.isInteger(o.at_hour) ? o.at_hour : undefined;
    const runs = Number.isInteger(o.every_runs) && o.every_runs > 0 ? o.every_runs : undefined;
    const clear = { everyMs: undefined, atHour: undefined, everyRuns: undefined };
    const job = { ...j, ...(every ? { ...clear, everyMs: every } : {}), ...(at !== undefined ? { ...clear, atHour: at } : {}), ...(runs ? { ...clear, everyRuns: runs } : {}) };
    if (typeof o.active_hours_only === "boolean") job.activeHoursOnly = o.active_hours_only;
    return job.everyMs || job.everyRuns || job.atHour !== undefined ? [job] : [];
  });
}

export function hourIn(now: number, tz: string): number {
  return Number(new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric", hourCycle: "h23" }).format(now));
}
const dayIn = (now: number, tz: string) => new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(now);

/** Whether `job` should start now, given when it last started (ms, 0 = never) and the worker runs started since. */
export function due(job: Job, last: number, now: number, cfg: Record<string, any>, runsSince = 0): boolean {
  const tz = cfg.active_hours_tz || "UTC";
  const window = Number.isInteger(cfg.active_hours_start) && Number.isInteger(cfg.active_hours_end);
  if (job.activeHoursOnly && window) {
    const h = hourIn(now, tz);
    if (h < cfg.active_hours_start || h >= cfg.active_hours_end) return false;
  }
  if (job.everyMs) return now - last >= job.everyMs;
  if (job.everyRuns) return runsSince >= job.everyRuns;
  return hourIn(now, tz) === job.atHour && (!last || dayIn(last, tz) !== dayIn(now, tz));
}

interface State { last: Record<string, number>; pid: Record<string, number> }
const statePath = (root: string) => join(root, "scheduler");
const readState = (root: string): State => ({ last: {}, pid: {}, ...store.doc<Partial<State>>(statePath(root), {}) });
const alive = (pid: number | undefined) => {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
};

/** Interval jobs that should have started three cadences ago and did not (serve down or wedged), with their last start. */
export function stalled(root: string, cfg: Record<string, any>, now = Date.now()): { name: string; last: string | null }[] {
  const s = readState(root);
  return jobs(cfg).filter((j) => j.everyMs && due(j, (s.last[j.name] ?? 0) + 2 * j.everyMs, now, cfg))
    .map((j) => ({ name: j.name, last: s.last[j.name] ? new Date(s.last[j.name]!).toISOString() : null }));
}

/** Start every due job that is not still running; children are detached so a serve restart does not cut a sync short. */
export function tick(root: string, cfg: Record<string, any>, now = Date.now(), bun = process.execPath): string[] {
  const s = readState(root);
  const started: string[] = [];
  const starts = jobs(cfg).some((j) => j.everyRuns) ? store.rows<{ event: string; at: string }>(join(root, "runs")).filter((r) => r.event === "start").map((r) => Date.parse(r.at)) : [];
  for (const j of jobs(cfg)) {
    // First sight of a run-count job starts its count now instead of firing on the whole history.
    if (j.everyRuns && !s.last[j.name]) s.last[j.name] = now;
    const since = j.everyRuns ? starts.filter((t) => t > (s.last[j.name] ?? 0)).length : 0;
    if (alive(s.pid[j.name]) || !due(j, s.last[j.name] ?? 0, now, cfg, since)) continue;
    const [head, ...rest] = j.cmd;
    const argv = head!.startsWith("bun:") ? [bun, join(root, head!.slice(4)), ...rest] : [head!, ...rest];
    mkdirSync(join(root, "logs"), { recursive: true });
    const out = openSync(join(root, "logs", `${j.log}.log`), "a"), err = openSync(join(root, "logs", `${j.log}.error.log`), "a");
    try {
      const child = spawn(argv[0]!, argv.slice(1), { cwd: root, stdio: ["ignore", out, err], detached: true, env: process.env });
      child.on("error", (e) => console.error(`error: job ${j.name}: ${e.message}`));
      child.unref();
      s.pid[j.name] = child.pid ?? 0;
      s.last[j.name] = now;
      started.push(j.name);
    } finally {
      closeSync(out); closeSync(err);
    }
  }
  store.setDoc(statePath(root), s);
  return started;
}
