// node:child_process: Bun.spawn cannot detach workers into their own process group.
import * as store from "./lib/store.ts";
import { todoEnv } from "./todos.ts";
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec } from "./lib/util.ts";
import { escapeRe, localConfig, org } from "./lib/org.ts";
import { oneShot } from "./lib/worker.ts";
import { githubBudget } from "./lib/github-budget.ts";
import { GATED_KINDS, record, tierFor } from "./lib/tiers.ts";
import { repoExcluder } from "./review-poller.ts";
import { summarize, withSessionId } from "./session-summary.ts";
import { finalMessage, needsNudge, NUDGE } from "./wait-nudge.ts";
import { errorTargets, triagePrompt } from "./error-triage.ts";
import { workerArgs as securityArgs, workerEnv as securityEnv, workerPrompt as securityPrompt } from "./security-escalations.ts";
import { admitted, DIRECT, holdSettles, isRequested, peers, reviewRequests, scopeOf } from "../../packages/core/src/review-request.ts";

/** Workers running at once: config.toml `concurrency` (a positive integer), else 50. */
export function concurrency(cfg: Record<string, any> = localConfig()): number {
  const n = cfg.concurrency;
  return Number.isInteger(n) && n > 0 ? n : 50;
}
export const CONCURRENCY = concurrency();
/** Own-PR responders share the host's GitHub access with reviewers; keep them from crowding it out. */
export const AUTHORED_CONCURRENCY = 5;
export const MAX_ATTEMPTS = 3;
export const BACKOFF_MS = 10 * 60_000;
/** Times an exhausted job gets a fresh budget after another worker succeeds (outage recovered). */
export const MAX_REVIVALS = 3;
export { POLLER_SOURCE } from "../../packages/core/src/review-request.ts";
const UNLANDED_APPROVALS = new Set(["write-rejected", "write-outcome-unknown"]);

export type JobState = "waiting" | "running" | "done" | "exhausted";
export interface Job {
  url: string;
  kind?: "authored" | "task" | "triage" | "security";
  scope: string;
  head: string;
  updated: string;
  priority: number;
  state: JobState;
  attempts: number;
  enqueued_at: string;
  pid?: number;
  started_at?: string;
  finished_at?: string;
  next_at?: string;
  exit_code?: number | null;
  evidence?: string | null;
  revivals?: number;
  /** Another worker succeeded since this job's latest failure, so that failure is the PR's own and an outage revival does not apply. */
  peer_ok?: boolean;
  /** Model override this attempt ran on; "default" means worker_command as configured. */
  model?: string;
  /** Claude session pinned for this attempt (--session-id), resumed afterwards for its summary. */
  session_id?: string;
  /** worker.log size when this attempt started, so its exit can read only its own output. */
  log_offset?: number;
  /** The attempt died on the account's usage limit, not on the PR: retry after the reset without spending budget. */
  rate_limited_until?: string;
  /** I am a requested reviewer: the run must end in approve or request-changes, never a silent hold. */
  requested?: boolean;
  /** The attempt ended on a wait: the next start resumes this session with NUDGE instead of a new run. */
  nudge_session?: string;
  /** The one resume after a wait ending was used; a second wait ending is a failure. */
  nudged?: boolean;
  /** A dependency bot opened it: nobody else will act on its blockers, so the worker fixes them on its branch. */
  editable?: boolean;
  /** Triage: ledger rows sharing one error signature. */
  members?: string[];
  error?: string;
}
export type Queue = Record<string, Job>;
type Row = Record<string, any>;
export interface Target {
  url: string;
  /** "authored": the user's own PR, answered by the respond prompt instead of a review. */
  kind?: "authored" | "task" | "triage" | "security";
  scope: string;
  head: string;
  updated: string;
  priority: number;
  /** Ledger `evidence_sha256`; only a worker's `record` changes it (sync refreshes `decision` too). */
  evidence?: string | null;
  /** I am a requested reviewer: the run must end in approve or request-changes, never a silent hold. */
  requested?: boolean;
  /** A dependency bot opened it: nobody else will act on its blockers, so the worker fixes them on its branch. */
  editable?: boolean;
  members?: string[];
  error?: string;
}

/** The poller scope a row belongs to, or null when every request is direct. */
export function rowScope(row: Row): string | null {
  return reviewRequests(row).find((r) => r.active && r.scope !== DIRECT)?.scope ?? null;
}

// The agent's own approval turns these green, so they must not re-trigger the job that wrote it.
const OWN_CHECKS = new Set(["validate-review", "require-approval"]);
/** CI outcome a hold waited on: a check finishing changes no head or updatedAt, so it must change the job key. Pending progress is not an outcome. */
export function ciKey(checks: unknown): string {
  if (!Array.isArray(checks)) return "ci:unknown";
  const rest = checks.filter((c) => !OWN_CHECKS.has(c?.name));
  const failed = rest.filter((c) => c?.state !== "success" && c?.state !== "pending").map((c) => `${c.state}:${c.name}`).sort();
  const pending = rest.some((c) => c?.state === "pending") ? ["pending"] : [];
  return failed.length || pending.length ? `ci:${[...failed, ...pending].join(",")}` : "ci:green";
}
const ciPart = (updated: string) => updated.slice(updated.indexOf("|") + 1);

/** Rows a worker should process now: scoped or directly requested, queued or awaiting post-approval verification. */
// A scope's exclude_repo_patterns also holds for rows already in the ledger, not only for new search hits.
// Re-applies scope filters every tick so narrowing a scope also drops PRs already listed under it.
export function scopeExcluder(scopes: { name: string; repo?: string; repos?: string[]; exclude_repo_patterns?: string[]; max_age_days?: number }[] = localConfig().scopes ?? [], now = Date.now()): (url: string, scope: string, updatedAt?: string) => boolean {
  const by = new Map(scopes.map((s) => {
    const allowed = [s.repo, ...(s.repos ?? [])].filter(Boolean).map((r) => r!.toLowerCase());
    return [s.name, { repo: repoExcluder(s.exclude_repo_patterns), maxAge: s.max_age_days, allowed }];
  }));
  return (url, scope, updatedAt) => {
    const s = by.get(scope);
    // A scope removed from config stops its rows too; direct requests have no scope entry.
    if (!s) return scope !== DIRECT && by.size > 0;
    if (s.repo(url)) return true;
    // Narrowing repo/repos also drops rows queued under the wider list.
    if (s.allowed.length && !s.allowed.includes(url.replace(/^https:\/\/github\.com\//, "").replace(/\/pull\/\d+$/, "").toLowerCase())) return true;
    return !!(s.maxAge && updatedAt && Date.parse(updatedAt) < now - s.maxAge * 86_400_000);
  };
}

/** Authors whose PRs the worker may edit: dependency bots never answer review feedback themselves. */
export const EDITABLE_AUTHORS = new Set(["app/dependabot", "dependabot[bot]", "app/renovate", "renovate[bot]"]);

/** Another human already reviewing an unrequested PR owns it, unless GitHub still wants one more approval (bot PRs, CODEOWNERS). */
export const takenByOther = (row: Row, selves: Set<string>): boolean => !admitted([], peers(row.live ?? {}, selves));

const selfLogins = (cfg: Record<string, any> = localConfig()) => new Set<string>((cfg.exclude_authors ?? []).map((l: string) => l.toLowerCase()));

export function targets(rows: Row[], excluded: (url: string, scope: string, updatedAt?: string) => boolean = scopeExcluder(), selves: Set<string> = selfLogins()): Target[] {
  const out: Target[] = [];
  for (const r of rows) {
    // A queued row with no poller scope came in directly (request, dismissed review, manual): it still owes a review.
    // requested: any tool (GitHub, a task, ...) asked me, so the run must leave a verdict.
    const reqs = reviewRequests(r);
    const scope = scopeOf(reqs);
    if (excluded(r.url, scope, r.live?.updatedAt)) continue;
    if (r.live?.isDraft) continue; // drafts are not ready for review; they re-enter once marked ready
    const head = r.live?.headRefOid ?? r.intake?.head_sha ?? "";
    const updated = `${r.live?.updatedAt ?? ""}|${ciKey(r.live?.checks)}`;
    const approvedHead = r.approval?.head_sha;
    const verifying = r.approval?.verification === "pending";
    // A rejected or unknown approval write never landed on GitHub, so the head still needs a review.
    const landed = !UNLANDED_APPROVALS.has(r.approval?.verification);
    const evidence = r.evidence_sha256 ?? null;
    const editable = EDITABLE_AUTHORS.has(r.live?.author?.login ?? "");
    if (r.status === "queued" && !admitted(reqs, peers(r.live ?? {}, selves))) continue;
    const requested = isRequested(reqs);
    // Re-reviewing an unchanged approved head only risks clobbering its evidence; once sync invalidated that evidence, it must be reviewed again.
    if (r.status === "queued" && !(approvedHead && approvedHead === head && landed && evidence && !verifying))
      out.push({ url: r.url, scope, head, updated, priority: r.priority ?? 50, evidence, ...(requested ? { requested } : {}), ...(editable ? { editable } : {}) });
    else if (r.status === "approval_pending_verification" && verifying)
      out.push({ url: r.url, scope, head, updated, priority: r.priority ?? 50, evidence });
  }
  return out;
}

/** Pure state transition: settle finished jobs, sync with targets, pick jobs to start. */
export function plan(
  queue: Queue,
  wanted: Target[],
  now: number,
  alive: (pid: number) => boolean,
  limit = CONCURRENCY,
  authoredLimit = AUTHORED_CONCURRENCY,
): { queue: Queue; start: Job[] } {
  const iso = new Date(now).toISOString();
  const want = new Map(wanted.map((t) => [t.url, t]));
  const next: Queue = {};
  let succeeded = false;
  for (const [url, job] of Object.entries(queue)) {
    const t = want.get(url);
    if (job.state === "running" && job.pid && alive(job.pid)) {
      next[url] = job;
      continue;
    }
    if (!t) {
      succeeded ||= job.state === "running" && job.exit_code === 0;
      continue; // processed: the row left the queue
    }
    // A review that exited clean caused the only activity on its own PR (approval, comments) unless head or CI moved.
    const ownWrite = !job.kind && job.state === "running" && job.exit_code === 0 && t.head === job.head && ciPart(t.updated) === ciPart(job.updated);
    // A new head, PR activity (e.g. resolved threads) or a CI outcome change is new work with a fresh budget.
    if (t.head !== job.head || (t.updated !== job.updated && !ownWrite)) continue;
    if (ownWrite) job.updated = t.updated;
    if (job.state === "running" && job.exit_code !== 0 && job.rate_limited_until) {
      next[url] = { ...job, pid: undefined, finished_at: iso, state: "waiting", attempts: Math.max(0, job.attempts - 1), next_at: job.rate_limited_until, rate_limited_until: undefined };
      continue;
    }
    if (job.state === "running" && job.exit_code !== 0 && job.nudge_session) {
      // Ended on a wait with the ball still mine: resume it once right away, without spending an attempt.
      next[url] = { ...job, pid: undefined, finished_at: iso, state: "waiting", attempts: Math.max(0, job.attempts - 1), next_at: undefined };
      continue;
    }
    if (job.state === "running") {
      // A clean exit is done even without new evidence: the worker held the PR (CI red, open threads) and only a PR or CI change is new work.
      // Except when I was asked: a requested review whose row is still queued ended in a silent hold, which leaves the author waiting on me.
      const clean = job.exit_code === 0;
      const ok = holdSettles(!job.kind && !!(t.requested || t.editable), clean);
      if (clean && !ok) console.log(JSON.stringify({ event: "REQUESTED_HOLD", url, attempt: job.attempts, at: iso }));
      next[url] = {
        ...job,
        pid: undefined,
        finished_at: iso,
        state: ok ? "done" : job.attempts >= MAX_ATTEMPTS ? "exhausted" : "waiting",
        next_at: ok ? undefined : new Date(now + BACKOFF_MS).toISOString(),
        peer_ok: undefined,
      };
      succeeded ||= ok;
    } else if (!job.kind && (t.requested || t.editable) && job.state === "done") {
      // A hold settled before the requested rule (or before the request arrived) is still a silent hold on a requested PR.
      const out = job.attempts >= MAX_ATTEMPTS;
      next[url] = { ...job, requested: t.requested, editable: t.editable, state: out ? "exhausted" : "waiting", next_at: undefined };
    } else if (job.kind === "authored" && job.state === "done") {
      // Still my turn at the same key: the verdict was transient (e.g. mergeable UNKNOWN), so the work is not done.
      const out = job.attempts >= MAX_ATTEMPTS;
      next[url] = { ...job, state: out ? "exhausted" : "waiting", next_at: out ? undefined : new Date(now + BACKOFF_MS).toISOString() };
    } else next[url] = { ...job, priority: t.priority, scope: t.scope, evidence: t.evidence, requested: t.requested, editable: t.editable, members: t.members, error: t.error };
  }
  // A worker just succeeded, so the host (tokens, network) works again: retry jobs that exhausted during an outage.
  if (succeeded)
    for (const j of Object.values(next))
      if (j.state === "exhausted" && !j.peer_ok && (j.revivals ?? 0) < MAX_REVIVALS)
        Object.assign(j, { state: "waiting", attempts: 0, next_at: undefined, revivals: (j.revivals ?? 0) + 1 });
      else if (j.state === "waiting" && j.attempts > 0 && j.next_at) j.peer_ok = true;
  for (const t of wanted)
    if (!next[t.url]) next[t.url] = { ...t, state: "waiting", attempts: 0, enqueued_at: iso };
  const running = Object.values(next).filter((j) => j.state === "running").length;
  const ready = Object.values(next)
    .filter((j) => j.state === "waiting" && (!j.next_at || Date.parse(j.next_at) <= now))
    .sort((a, b) => a.priority - b.priority || a.enqueued_at.localeCompare(b.enqueued_at));
  // Own-PR responders and work-tool task workers each get their own cap.
  const busy: Record<string, number> = {};
  for (const j of Object.values(next)) if (j.state === "running" && j.kind) busy[j.kind] = (busy[j.kind] ?? 0) + 1;
  const start = ready
    .filter((j) => !j.kind || (busy[j.kind] = (busy[j.kind] ?? 0) + 1) <= authoredLimit)
    .slice(0, Math.max(0, limit - running));
  for (const j of start) {
    j.state = "running";
    j.attempts += 1;
    j.started_at = iso;
    j.finished_at = undefined;
    j.next_at = undefined;
    j.exit_code = undefined;
  }
  return { queue: next, start };
}

/** The worker's argv resuming `sessionId` with `prompt` in place of the task prompt. */
export function resumeArgs(args: string[], sessionId: string, prompt: string): string[] {
  const i = args.lastIndexOf("-p");
  if (i < 0) return args;
  return [...args.slice(0, i), "--resume", sessionId, "-p", prompt];
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

// PIDs get reused (e.g. by a browser), so a live PID only counts if it is still this PR's worker.
function workerAlive(pid: number, q: Queue): boolean {
  if (!pidAlive(pid)) return false;
  const url = Object.values(q).find((j) => j.pid === pid)?.url;
  return !!url && exec(["ps", "-o", "command=", "-p", String(pid)]).stdout.includes(url);
}

export const queuePath = (root: string) => join(root, "logs/queue.json");

export function readQueue(root: string): Queue {
  return store.readJson(queuePath(root), {});
}

function writeQueue(root: string, q: Queue) {
  store.writeJson(queuePath(root), q, 2);
}

const RESPOND_SKILL = "skills/respond-authored-prs/SKILL.md";
const TASK_SKILL = "skills/respond-tasks/SKILL.md";
function argv(root: string, job: Job): string[] {
  const config = localConfig(join(root, "config/config.toml"));
  const command: string[] = config.worker_command;
  if (job.kind === "triage") return oneShot(command, triagePrompt(job), tierFor(job.scope));
  if (job.kind === "security") return securityArgs(oneShot(command, securityPrompt(job.url, job.head)));
  if (job.kind === "task")
    return oneShot(command, `Read ${TASK_SKILL} and follow it for exactly this task (${job.scope === "watched" ? "a watched person's task" : `${job.scope} axis`}): ${job.url}`, tierFor(job.scope));
  if (job.kind === "authored")
    return oneShot(command, `Read ${RESPOND_SKILL} and follow it for exactly this pull request you authored: ${job.url}`, tierFor(job.scope));
  const scope = (config.scopes ?? []).find((s: any) => s.name === job.scope);
  // Direct requests get the full review; only scoped team PRs narrow to their profile.
  const focus = scope ? ` Read ${scope.profile} and check only those viewpoints.` : "";
  // A requested review must leave the author a verdict; an unrequested one stays silent unless it approves.
  const mode = job.requested
    ? " I am a requested reviewer on this PR: end with approve or request-changes (see \"Requested vs unrequested\" in the skill); a silent hold is a failed run."
    : " I am not a requested reviewer on this PR: approve when every gate passes, otherwise write nothing to the PR.";
  const edit = job.editable
    ? " A dependency bot opened this PR, so nobody else will act on it: fix its blockers yourself (see \"Dependency bot PRs\" in the skill) by pushing to its head branch, then review the new head."
    : "";
  return [
    ...command.slice(0, -1),
    command.at(-1) + focus + mode + edit + " Process only this PR this run; skip full-ledger sync and delivery checks: " + job.url,
  ];
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** Fallback pause when the CLI's limit message names no parsable reset time. */
export const RATE_LIMIT_FALLBACK_MS = 60 * 60_000;

/** Wall-clock time in a named zone -> epoch ms (two passes settle DST edges). */
function zoned(y: number, mo: number, d: number, h: number, mi: number, tz: string): number {
  const fmt = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" });
  const want = Date.UTC(y, mo, d, h, mi);
  let t = want;
  for (let i = 0; i < 2; i++) {
    const p = Object.fromEntries(fmt.formatToParts(t).map((x) => [x.type, x.value]));
    t += want - Date.UTC(+p.year!, +p.month! - 1, +p.day!, +p.hour!, +p.minute!);
  }
  return t;
}

/** If worker output shows the account's usage limit (429), when to try again; otherwise null. */
export function rateLimitUntil(output: string, now: number): number | null {
  let msg: string | null = null;
  for (const line of output.split("\n")) {
    if (!line.includes('"api_error_status":429')) continue;
    try {
      const r = JSON.parse(line);
      if (r.type === "result" && r.api_error_status === 429) msg = String(r.result ?? "");
    } catch {}
  }
  if (msg === null) return null;
  const m = /resets (?:([A-Z][a-z]{2}) (\d{1,2}) at )?(\d{1,2})(?::(\d{2}))?\s*(am|pm)(?: \(([^)]+)\))?/i.exec(msg);
  if (!m) return now + RATE_LIMIT_FALLBACK_MS;
  const tz = m[6] ?? "UTC";
  const h = (+m[3]! % 12) + (m[5]!.toLowerCase() === "pm" ? 12 : 0);
  const mi = +(m[4] ?? 0);
  try {
    const today = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "numeric", day: "numeric" }).formatToParts(now).map((x) => [x.type, x.value]));
    const mo = m[1] ? MONTHS.indexOf(m[1]) : +today.month! - 1;
    const d = m[2] ? +m[2] : +today.day!;
    let y = +today.year!;
    let t = zoned(y, mo, d, h, mi, tz);
    if (!m[1] && t <= now) t += 24 * 60 * 60_000;
    if (m[1] && t <= now) t = zoned(++y, mo, d, h, mi, tz);
    return mo < 0 ? now + RATE_LIMIT_FALLBACK_MS : t;
  } catch {
    return now + RATE_LIMIT_FALLBACK_MS;
  }
}

export const rateLimitPath = (root: string) => join(root, "logs/review-poller/rate-limit.json");
/** Epoch ms until which no worker may start, or 0. */
export function pausedUntil(root: string): number {
  const until = Date.parse(store.readJson<{ until?: string }>(rateLimitPath(root), {}).until ?? "");
  return Number.isFinite(until) ? until : 0;
}

// 126/127: the runner itself could not be executed (config or PATH broken), so no session ran.
export const launchFailed = (code: number | null) => code === 126 || code === 127;

// EX_CONFIG (sysexits 78): the runner itself is misconfigured (e.g. a missing login token), so every job dies the same way.
// Like a 429 it says nothing about the PR: pause the queue instead of spending each job's attempts.
export const CONFIG_PAUSE_MS = 15 * 60_000;
export const configFailed = (code: number | null) => code === 78;

function readFrom(path: string, offset: number): string {
  try {
    const buf = readFileSync(path);
    return buf.subarray(Math.min(offset, buf.length)).toString("utf8");
  } catch {
    return "";
  }
}

export function recordExit(root: string, url: string, pid: number | undefined, code: number | null) {
  const q = readQueue(root);
  const job = q[url];
  if (!job || job.pid !== pid) return;
  job.exit_code = code;
  if (code !== 0) {
    // Output of concurrent workers interleaves, but the usage limit is account-wide, so any 429 since this start means this run hit it too.
    const until = configFailed(code) ? Date.now() + CONFIG_PAUSE_MS : rateLimitUntil(readFrom(join(root, "logs/review-poller/worker.log"), job.log_offset ?? 0), Date.now());
    if (until) {
      job.rate_limited_until = new Date(until).toISOString();
      if (until > pausedUntil(root)) {
        store.writeJson(rateLimitPath(root), { until: job.rate_limited_until, at: new Date().toISOString() }, 2);
        console.log(JSON.stringify({ event: "RATE_LIMITED", until: job.rate_limited_until, url }));
      }
    }
  }
  if (code !== 0 && !job.rate_limited_until && job.kind && job.session_id) {
    // The check says the ball is still mine; a final message that only promises to wait is not an outcome.
    const last = finalMessage(readFrom(join(root, "logs/review-poller/worker.log"), job.log_offset ?? 0), job.session_id);
    if (needsNudge(last)) {
      const outcome = job.nudged ? "failed" : "resumed";
      if (!job.nudged) Object.assign(job, { nudge_session: job.session_id, nudged: true });
      const ev = { event: "WAIT_DECLARED", url, outcome, attempt: job.attempts, at: new Date().toISOString(), tail: last.slice(-200) };
      store.appendText(join(root, "logs/wait-declared.jsonl"), JSON.stringify(ev) + "\n");
      console.log(JSON.stringify(ev));
    }
  }
  writeQueue(root, q);
  if (job.rate_limited_until) return; // the limit says nothing about this PR or model tier
  if (job.kind && GATED_KINDS.has(job.kind) && !launchFailed(code))
    record({ scope: job.scope, kind: job.kind, model: job.model ?? "default", ok: code === 0, at: new Date().toISOString() }, join(root, "logs/tiers/outcomes.jsonl"));
  console.log(JSON.stringify({ event: code === 0 ? "QUEUE_DONE" : "QUEUE_FAILED", url, exit_code: code, at: new Date().toISOString() }));
}

// Exit codes land in a file so a serve restart cannot lose them and turn a finished review into a retry.
export const exitPath = (root: string, url: string) =>
  join(root, "logs/review-poller/exit", new Bun.CryptoHasher("sha1").update(url).digest("hex"));

/** Fill exit codes of running jobs from durable exit files. */
export function settleExits(q: Queue, read: (url: string) => string | null): Queue {
  for (const job of Object.values(q)) {
    if (job.state !== "running" || job.exit_code != null) continue;
    const raw = read(job.url)?.trim();
    if (raw && /^\d+$/.test(raw)) job.exit_code = Number(raw);
  }
  return q;
}

const readExit = (root: string) => (url: string) => {
  try {
    return readFileSync(exitPath(root, url), "utf8");
  } catch {
    return null;
  }
};

// The respond worker's own exit is not the verdict: the job is done only when a live re-check shows the ball left the author.
// The shell exits with the verdict itself: recordExit takes the child's exit code, so a trailing echo would turn every failure into 0.
const SCRIPT = '"$@"; c=$?; echo $c > "$QUEUE_EXIT_FILE"; exit $c';
// A live pre-check skips the agent when the ball already left the author since the ledger was synced.
const AUTHORED_SCRIPT = '"$QUEUE_BUN" "$QUEUE_AUTHORED" precheck "$QUEUE_URL" && { echo 0 > "$QUEUE_EXIT_FILE"; exit 0; }; "$@"; "$QUEUE_BUN" "$QUEUE_AUTHORED" check "$QUEUE_URL"; c=$?; echo $c > "$QUEUE_EXIT_FILE"; exit $c';
const TASK_SCRIPT = '"$@"; "$QUEUE_BUN" "$QUEUE_TASKS" check "$QUEUE_URL"; c=$?; echo $c > "$QUEUE_EXIT_FILE"; exit $c';
// An escalation is done only when its current cycle carries an investigation record.
const SECURITY_SCRIPT = '"$@"; "$QUEUE_BUN" "$QUEUE_SECURITY" check "$QUEUE_URL"; c=$?; echo $c > "$QUEUE_EXIT_FILE"; exit $c';

let lastGithubBlock: string | null = null;
const runningCount = (q: Queue) => Object.values(q).filter((j) => j.state === "running").length;

export function tick(root: string, rows: Row[], now = Date.now(), authored: Target[] = [], tasks: Target[] = [], security: Target[] = []): Job[] {
  const q = settleExits(readQueue(root), readExit(root));
  // While the account is over its usage limit every worker dies at once: settle exits but start nothing.
  // Account switching is the worker_command's job (e.g. a wrapper that retries on another login); this only waits out a 429.
  const paused = now < pausedUntil(root);
  // GitHub's per-user limit is shared with other sessions: start only the workers that fit in what is left.
  const gh = paused ? null : githubBudget(runningCount(q), now);
  if (gh && gh.starts === 0) {
    const until = gh.until ? new Date(gh.until).toISOString() : "";
    if (lastGithubBlock !== until) console.log(JSON.stringify({ event: "GITHUB_BUDGET_BLOCKED", reason: gh.reason, until }));
    lastGithubBlock = until;
  } else lastGithubBlock = null;
  const { queue, start } = plan(q, [...errorTargets(rows), ...targets(rows), ...authored.map((t) => ({ ...t, kind: "authored" as const })), ...tasks.map((t) => ({ ...t, kind: "task" as const })), ...security.map((t) => ({ ...t, kind: "security" as const }))], now, (pid) => workerAlive(pid, q), paused ? 0 : Math.min(CONCURRENCY, runningCount(q) + (gh?.starts ?? Infinity)));
  const logPath = join(root, "logs/review-poller/worker.log");
  const log = openSync(logPath, "a");
  let failure: Error | null = null;
  try {
    for (const job of start) {
      try {
        const exit = exitPath(root, job.url);
        job.log_offset = existsSync(logPath) ? statSync(logPath).size : 0;
        mkdirSync(join(exit, ".."), { recursive: true });
        rmSync(exit, { force: true });
        const resume = job.nudge_session;
        job.nudge_session = undefined;
        job.session_id = resume ?? crypto.randomUUID();
        const args = resume ? resumeArgs(argv(root, job), resume, NUDGE) : withSessionId(argv(root, job), job.session_id);
        const env = {
          ...(job.kind === "security" ? securityEnv(process.env) : process.env),
          ...todoEnv(job.session_id),
          // Marks the worker as a delegate: checkout-guard denies its git writes in a main checkout.
          LEDGER_JOB: "1",
          QUEUE_EXIT_FILE: exit,
          QUEUE_URL: job.url,
          QUEUE_BUN: process.execPath,
          QUEUE_AUTHORED: join(root, "app/src/authored-prs.ts"),
          QUEUE_TASKS: join(root, "app/src/tasks.ts"),
          QUEUE_SECURITY: join(root, "app/src/security-escalations.ts"),
        };
        const child = spawn("/bin/sh", ["-c", job.kind === "authored" ? AUTHORED_SCRIPT : job.kind === "task" ? TASK_SCRIPT : job.kind === "security" ? SECURITY_SCRIPT : SCRIPT, "sh", ...args], {
          cwd: root,
          stdio: ["ignore", log, log],
          detached: true,
          env,
        });
        const sid = job.session_id;
        child.on("error", (e) => console.error(`error: queue spawn ${job.url}: ${e.message}`));
        child.on("exit", (code) => {
          recordExit(root, job.url, child.pid, code);
          // Prompt cache lives ~5 minutes: summarize right away, on the same account and flags.
          if (localConfig(join(root, "config/config.toml")).session_summary === true && !launchFailed(code)) void summarize(root, job.url, args, sid, env);
        });
        child.unref();
        job.pid = child.pid;
        job.model = tierFor(job.scope)?.model ?? "default";
        console.log(JSON.stringify({ event: "QUEUE_STARTED", url: job.url, attempt: job.attempts, at: new Date(now).toISOString() }));
      } catch (e) {
        // A spawn failure is the host's fault, not the PR's: give the attempt back.
        Object.assign(job, { state: "waiting", attempts: job.attempts - 1, started_at: undefined });
        failure ??= e as Error;
      }
    }
  } finally {
    closeSync(log);
  }
  writeQueue(root, queue);
  if (failure) throw failure;
  return start;
}
