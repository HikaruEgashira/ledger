// Periodic jobs run by serve itself instead of one launchd agent each: syncs, pollers and the nightly dream.
// Built-in jobs are listed here; config [jobs.<name>] overrides one (every_seconds, at_hour, every_runs, enabled)
// and a [jobs.<name>] with a `cmd` and no built-in of that name adds a new one. Output goes to logs/<log>.log / .error.log.
import { spawn, spawnSync } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import * as store from "./lib/store.ts";
import { stateEnv } from "./lib/paths.ts";
import { basename, join } from "node:path";

export interface Job {
  name: string;
  /** argv; a leading "bun:" entry runs that repo-relative script with this bun. */
  cmd: string[];
  /** Run every this many ms, or once a day at this local hour. */
  everyMs?: number;
  atHour?: number;
  /** Or after this many worker runs (queue starts) since its last start. */
  everyRuns?: number;
  /** Log file stem under logs/. */
  log: string;
}

const MIN = 60_000;
/** The jobs one launchd agent each used to run (launchd/*.plist.in before 2026-12-15), same commands, cadence and logs. */
export function builtins(cfg: Record<string, any>): Job[] {
  return [
    { name: "request-sync", cmd: ["bun:app/src/review-requests.ts", "sync-ledger"], everyMs: 10 * MIN, log: "review-request-sync" },
    { name: "direct-sync", cmd: ["bun:app/src/review-requests.ts", "sync-direct"], everyMs: MIN, log: "review-direct-sync" },
    { name: "mention-sync", cmd: ["bun:app/src/tasks.ts", "sync", "--phase", "mention"], everyMs: MIN, log: "review-mention-sync" },
    { name: "task-sync", cmd: ["bun:app/src/tasks.ts", "sync"], everyMs: 4 * MIN, log: "review-task-sync" },
    // Separate from task-sync: it needs no agent and keeps running where task-sync is disabled.
    { name: "issue-sync", cmd: ["bun:app/src/tasks.ts", "sync-issues"], everyMs: 10 * MIN, log: "review-issue-sync" },
    { name: "team-poller", cmd: ["bun:app/src/review-poller.ts"], everyMs: MIN, log: "review-team-poller" },
    { name: "decide-gh", cmd: ["bun:app/src/decide-gh.ts", "sync"], everyMs: MIN, log: "review-decide-gh" },
    { name: "code-sync", cmd: ["bun:app/src/lib/code-version.ts", "follow"], everyMs: 10 * MIN, log: "review-code-sync" },
    // Hourly so a night start missed to sleep or a usage limit is made up; dream.ts keeps to one a night and bounds its run.
    { name: "dream", cmd: ["bun:app/src/dream.ts", "run"], everyMs: 60 * MIN, log: "dream" },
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
    return job.everyMs || job.everyRuns || job.atHour !== undefined ? [job] : [];
  });
}

export function hourIn(now: number, tz: string): number {
  return Number(new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric", hourCycle: "h23" }).format(now));
}
const dayIn = (now: number, tz: string) => new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(now);

/** Whether `job` should start now, given when it last started (ms, 0 = never) and the worker runs started since. */
export function due(job: Job, last: number, now: number, cfg: Record<string, any>, runsSince = 0): boolean {
  const tz = cfg.timezone || "UTC";
  if (job.everyMs) return now - last >= job.everyMs;
  if (job.everyRuns) return runsSince >= job.everyRuns;
  return hourIn(now, tz) === job.atHour && (!last || dayIn(last, tz) !== dayIn(now, tz));
}

interface State { last: Record<string, number>; pid: Record<string, number> }
const statePath = (root: string) => join(root, "scheduler");
const readState = (root: string): State => ({ last: {}, pid: {}, ...store.doc<Partial<State>>(statePath(root), {}) });
/** The stored PID may have been reused since the last scheduler tick.
 * lstart is local time to the second, and the command distinguishes same-second starts. */
export function sameProcess(line: string, argv: string[], last: number): boolean {
  const match = /^(\w{3}\s+\w{3}\s+\d+\s+\d+:\d+:\d+\s+\d{4})\s+(.+)$/.exec(line.trim());
  if (!match) return false;
  const started = Date.parse(match[1]!);
  const cmd = match[2]!;
  const normalized = [basename(argv[0]!), ...argv.slice(1)].join(" ");
  return started >= Math.floor(last / 1000) * 1000 && started <= last + 5000 &&
    (cmd === normalized || cmd.endsWith("/" + normalized));
}

// The detached supervisor owns the timer even after serve exits. It only
// signals the subprocess it launched, never an identifier from SQLite.
export function supervisedCommand(argv: string[], bun: string, timeout = 30 * MIN): string[] {
  return [bun, import.meta.path, "--supervise", String(timeout), ...argv];
}

if (import.meta.main && process.argv[2] === "--supervise") {
  const timeout = Number(process.argv[3]);
  if (!Number.isSafeInteger(timeout) || timeout <= 0 || process.argv.length < 5) throw new Error("invalid supervised command");
  const child = Bun.spawn(process.argv.slice(4), { stdio: ["ignore", "inherit", "inherit"], timeout, killSignal: "SIGKILL" });
  process.exit(await child.exited);
}

function alive(pid: number | undefined, argv: string[], last: number, legacy: string[]): boolean {
  if (!pid || pid < 1) return false;
  try { process.kill(pid, 0); } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
  const ps = spawnSync("ps", ["-ww", "-p", String(pid), "-o", "lstart=", "-o", "command="],
    { encoding: "utf8", env: { ...process.env, LC_ALL: "C" }, timeout: 5000 });
  // If process inspection is unavailable, avoid duplicating a live sync.
  return ps.status !== 0 || sameProcess(ps.stdout, argv, last) || sameProcess(ps.stdout, legacy, last);
}

/** Interval jobs that should have started three cadences ago and did not (serve down or wedged), with their last start. */
export function stalled(root: string, cfg: Record<string, any>, now = Date.now()): { name: string; last: string | null }[] {
  const s = readState(root);
  return jobs(cfg).filter((j) => j.everyMs && due(j, (s.last[j.name] ?? 0) + 2 * j.everyMs, now, cfg))
    .map((j) => ({ name: j.name, last: s.last[j.name] ? new Date(s.last[j.name]!).toISOString() : null }));
}

/** Start every due job that is not still running; children are detached so a serve restart does not cut a sync short. `root` holds the store and logs/, `codeRoot` the scripts. */
export function tick(root: string, cfg: Record<string, any>, now = Date.now(), bun = process.execPath, codeRoot = root): string[] {
  const s = readState(root);
  const started: string[] = [];
  const starts = jobs(cfg).some((j) => j.everyRuns) ? store.rows<{ event: string; at: string }>(join(root, "runs")).filter((r) => r.event === "start").map((r) => Date.parse(r.at)) : [];
  for (const j of jobs(cfg)) {
    // First sight of a run-count job starts its count now instead of firing on the whole history.
    if (j.everyRuns && !s.last[j.name]) s.last[j.name] = now;
    const since = j.everyRuns ? starts.filter((t) => t > (s.last[j.name] ?? 0)).length : 0;
    if (!due(j, s.last[j.name] ?? 0, now, cfg, since)) continue;
    const [head, ...rest] = j.cmd;
    const command = head!.startsWith("bun:") ? [bun, join(codeRoot, head!.slice(4)), ...rest] : [head!, ...rest];
    const argv = j.log.startsWith("review-") ? supervisedCommand(command, bun) : command;
    if (alive(s.pid[j.name], argv, s.last[j.name] ?? 0, command)) continue;
    mkdirSync(join(root, "logs"), { recursive: true });
    const out = openSync(join(root, "logs", `${j.log}.log`), "a"), err = openSync(join(root, "logs", `${j.log}.error.log`), "a");
    try {
      const launchedAt = Date.now();
      const child = spawn(argv[0]!, argv.slice(1), { cwd: codeRoot, stdio: ["ignore", out, err], detached: true, env: { ...process.env, ...stateEnv(root, codeRoot) } });
      child.on("error", (e) => console.error(`error: job ${j.name}: ${e.message}`));
      child.unref();
      s.pid[j.name] = child.pid ?? 0;
      s.last[j.name] = Math.max(now, launchedAt);
      started.push(j.name);
    } finally {
      closeSync(out); closeSync(err);
    }
  }
  store.setDoc(statePath(root), s);
  return started;
}
