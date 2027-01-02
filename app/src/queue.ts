// node:child_process: Bun.spawn cannot detach workers into their own process group.
import * as store from "./lib/store.ts";
import { START_AUTHORED } from "./authored-prs.ts";
import { JUDGE_SKILL, SETTLED } from "./judge-context.ts";
import { REVIEW_SKILL } from "./review-context.ts";
import { todoEnv } from "./todos.ts";
import { STATE_ROOT, stateEnv } from "./lib/paths.ts";
import { spawn } from "node:child_process";
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, rmSync } from "node:fs";
import { setPriority } from "node:os";
import { basename, dirname, join } from "node:path";
import { exec } from "./lib/util.ts";
import { escapeRe, localConfig, org, writeApp } from "./lib/org.ts";
import { commandFor, oneShot, type RunnerChecks } from "./lib/worker.ts";
import { events, runnerFor, RUNNERS } from "./lib/runner.ts";
import { githubBudget } from "./lib/github-budget.ts";
import { appendRun, readRuns, NO_HOLD, policyFor, readLearnedPolicy, runBrakes, runUsage, type RunRecord } from "./lib/run-budget.ts";
import { GATED_KINDS, record, tierFor as tierOf } from "./lib/tiers.ts";
import { scopeExcluder as coreScopeExcluder, targetFacts, targetKind, type ScopeConfig, type ScopeExcluder } from "../../packages/core/src/review-target.ts";
import { shouldSummarize, summarize, withSessionId } from "./session-summary.ts";
import { finalMessage, needsNudge, NUDGE } from "./wait-nudge.ts";
import { settledReview } from "./task-reviews.ts";
import type { PrStatus } from "../../packages/core/src/pr.ts";
import { backlogHeld, deliveryArgs, deliveryTargets, lunaDelivery } from "./delivery-work.ts";
import { errorTargets, triagePrompt } from "./error-triage.ts";
import { blockingChecks } from "../../packages/core/src/review-gate.ts";
import { approvalGatedChecks, evaluate, hasConfirmedApproval, matchingChangeRequest, pendingHandoff, reviewAgents, selfApprovedHead } from "./reviewctl/core.ts";
import { taskWorkerEnv } from "./aws-profiles.ts";
import { DENIED_TOOLS, workerArgs as securityArgs, workerEnv as securityEnv, workerPrompt as securityPrompt } from "./security-escalations.ts";
import { admitted, DIRECT, holdSettles, isRequested, ownedReview, peers, reviewRequests, scopeOf } from "../../packages/core/src/review-request.ts";
import { blockWorkerReadiness, readWorkerReadiness, WORKER_AUTH_UNAVAILABLE_RE } from "./lib/token-sso.ts";

/** Workers running at once: config.toml `concurrency` (a positive integer), else 50. */
export function concurrency(cfg: Record<string, any> = localConfig()): number {
  const n = cfg.concurrency;
  return Number.isInteger(n) && n > 0 ? n : 50;
}
export const CONCURRENCY = concurrency();
export { OWNED_REASON } from "../../packages/core/src/review-request.ts";
/** Per-kind cap: config.toml `kind_concurrency`, else no cap beyond CONCURRENCY. */
export const AUTHORED_CONCURRENCY = Number.isInteger(localConfig().kind_concurrency) && localConfig().kind_concurrency > 0 ? localConfig().kind_concurrency : CONCURRENCY;
export { BACKOFF_MS, MAX_ATTEMPTS } from "../../packages/core/src/reconcile.ts";
import { BACKOFF_MS, MAX_ATTEMPTS, freshJob, reconcileJob } from "../../packages/core/src/reconcile.ts";
import { skillRef } from "./lib/extensions.ts";
export { MAX_REVIVALS, revivable } from "../../packages/core/src/start.ts";
import { hostHold, pickStarts, revivable, runsEscalated, startHold, type HoldUntil, type HostHold, type StartHold } from "../../packages/core/src/start.ts";
export { POLLER_SOURCE } from "../../packages/core/src/review-request.ts";

export type JobState = "waiting" | "running" | "done" | "exhausted";

export interface Job {
  url: string;
  kind?: "authored" | "task" | "triage" | "security" | "judge" | "delivery";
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
  delivery_rechecks?: number;
  /** Another worker succeeded since this job's latest failure, so that failure is the PR's own and an outage revival does not apply. */
  peer_ok?: boolean;
  /** Model override this attempt ran on; "default" means the kind's configured command. */
  model?: string;
  /** Runner adapter name (runner.ts). */
  provider?: string;
  /** A worker handed this job to the escalate runner (worker_commands.escalate). */
  escalate?: boolean;
  /** This last attempt runs on the kind's own runner: the escalate runner is at its usage limit. */
  own_runner?: boolean;
  /** Runner session for this attempt, resumed afterwards for nudges and summaries. */
  session_id?: string;
  /** worker.log size when this attempt started, so its exit can read only its own output. */
  log_offset?: number;
  /** The attempt died on the account's usage limit, not on the PR: retry after the reset without spending budget. */
  rate_limited_until?: string;
  /** I am a requested reviewer: the run must end in approve or request-changes, never a silent hold. */
  requested?: boolean;
  /** The attempt ended on a wait, or a review without a verdict: the next start resumes this session instead of a new run. */
  nudge_session?: string;
  /** The resumed session left its own work unfinished, rather than declaring a wait. */
  nudge_unfinished?: boolean;
  /** The one resume was used; a second such ending settles as it is. */
  nudged?: boolean;
  /** A dependency bot opened it: nobody else will act on its blockers, so the worker fixes them on its branch. */
  editable?: boolean;
  /** Triage: ledger rows sharing one error signature. */
  members?: string[];
  error?: string;
  /** Signature of the human events this run answers; see Target.trigger. */
  trigger?: string;
}
export type Queue = Record<string, Job>;
type Row = Record<string, any>;
export interface Target {
  decision?: { at: string; by: "human" | "auto" };
  origin?: import("./security-escalations.ts").OriginCheck;
  url: string;
  /** "authored": the user's own PR, answered by the respond prompt instead of a review. */
  kind?: "authored" | "task" | "triage" | "security" | "judge" | "delivery";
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
  /** A worker handed this review off: a job rebuilt for it still starts on the escalate runner. */
  escalate?: boolean;
  members?: string[];
  error?: string;
  /** Signature of human events (requests, mentions, replies, answers): a change since the last start bypasses the run brakes. */
  trigger?: string;
}

/** The poller scope a row belongs to, or null when every request is direct. */
export function rowScope(row: Row): string | null {
  return reviewRequests(row).find((r) => r.active && r.scope !== DIRECT)?.scope ?? null;
}

// The agent's own approval turns these green, so they must not re-trigger the job that wrote it.
/** CI outcome a hold waited on: a check finishing changes no head or updatedAt, so it must change the job key. Pending progress is not an outcome. */
export function ciKey(checks: unknown, now = Date.now(), agents: string[] = reviewAgents(), gated: string[] = approvalGatedChecks()): string {
  if (!Array.isArray(checks)) return "ci:unknown";
  // A review agent that stops answering drops out of the key, so its timeout is new work for the job that waited on it.
  const { failed, pending } = blockingChecks(checks, now, agents, undefined, gated);
  const parts = [...failed.map((n) => `failure:${n}`).sort(), ...(pending.length ? ["pending"] : [])];
  return parts.length ? `ci:${parts.join(",")}` : "ci:green";
}

/** Rows a worker should process now: scoped or directly requested, queued or awaiting post-approval verification. */
// A scope's exclude_repo_patterns also holds for rows already in the ledger, not only for new search hits.
export const scopeExcluder = (scopes: ScopeConfig[] = localConfig().scopes ?? [], now = Date.now()) => coreScopeExcluder(scopes, now);

/** Authors whose PRs the worker may edit: dependency bots never answer review feedback themselves. */
export const EDITABLE_AUTHORS = new Set(["app/dependabot", "dependabot[bot]", "app/renovate", "renovate[bot]"]);

/** Another human already reviewing an unrequested PR owns it, unless GitHub still wants one more approval (bot PRs, CODEOWNERS). */
export const takenByOther = (row: Row, selves: Set<string>, excluded = scopeExcluder()): boolean =>
  !admitted([], peers(row.live ?? {}, selves), ownedReview(row, excluded.ownedScopes));

const selfLogins = (cfg: Record<string, any> = localConfig()) => new Set<string>((cfg.exclude_authors ?? []).map((l: string) => l.toLowerCase()));

export { selfApprovedHead } from "./reviewctl/core.ts";

/** The author wrote after my last confirmed change request, whichever head it was on. */
export const repliedSinceChangeRequest = (r: Row): boolean =>
  r.change_request?.write_outcome === "confirmed" && !!r.live?.authorRepliedAt && Date.parse(r.live.authorRepliedAt) > Date.parse(r.change_request.submitted_at);

/** My confirmed change request still stands on the current head: until the author pushes, replies or re-requests, a run only reaches the same hold. */
export function authorTurn(r: Row, selves: Set<string>): boolean {
  const head = r.live?.headRefOid;
  const cr = r.change_request;
  if (!head || cr?.head_sha !== head || cr?.write_outcome !== "confirmed" || !matchingChangeRequest(r.live, cr, undefined, selves)) return false;
  if (repliedSinceChangeRequest(r)) return false;
  const mine = ((r.live?.latestReviews ?? []) as Row[]).filter((v) => selves.has(String(v?.author?.login ?? "").toLowerCase()));
  return mine.length > 0 && mine.every((v) => v?.state === "CHANGES_REQUESTED");
}

/** The head conflicts with its base; UNKNOWN keeps the last computed answer for the same head. */
export const conflicting = (r: Row): boolean =>
  r.live?.mergeable === "CONFLICTING" || (r.live?.mergeable === "UNKNOWN" && !!r.conflict_head && r.conflict_head === r.live.headRefOid);

/** Who acts next on a row in this status while its verdict is still owed. `me`: the status is only what the evaluator recommends, nothing has reached GitHub yet. */
export const NEXT_ACTOR: Record<PrStatus, "me" | "ci" | "elsewhere"> = {
  queued: "me", reviewing: "me", changes_requested: "me", ready_to_approve: "me",
  waiting_ci: "ci",
  // Judgment, write recovery, verification, the owner's answer, delivery and finished rows each have their own path.
  candidate: "elsewhere", dismissed: "elsewhere", error: "elsewhere", approval_pending_verification: "elsewhere", approved: "elsewhere", escalation: "elsewhere",
  merged_waiting_release: "elsewhere", release_in_progress: "elsewhere", post_release_monitoring: "elsewhere", recovering: "elsewhere", recovered_monitoring: "elsewhere",
  completed: "elsewhere", closed: "elsewhere", delivery_abandoned: "elsewhere",
};

/** An open PR I must answer stays work until GitHub holds my verified verdict, whoever asked and however far the last run got. */
export function owesVerdict(r: Row, mustAnswer: boolean): boolean {
  if (!mustAnswer || r.live?.state !== "OPEN" || settledReview(r)) return false;
  const next = NEXT_ACTOR[r.status as PrStatus];
  return next === "me" || (next === "ci" && ciKey(r.live.checks).startsWith("ci:failure:"));
}

export function targets(rows: Row[], excluded: ScopeExcluder = scopeExcluder(), selves: Set<string> = selfLogins()): Target[] {
  const out: Target[] = [];
  for (const r of rows) {
    const reqs = reviewRequests(r);
    // requested: any tool (GitHub, a task, ...) asked me, or an owned scope (review-poller owned = true) asks by configuration, so the run must leave a verdict.
    const requested = isRequested(reqs) || ownedReview(r, excluded.ownedScopes);
    const userAt = reqs.find((q) => q.source === "user" && q.active && q.strength === "required")?.at;
    // A local approval with invalidated evidence still needs a fresh read, even on the same head.
    const recheck = r.live?.state === "OPEN" && r.approval?.verification === "post-approval-threads-and-live-state" &&
      !!r.approval.head_sha && r.approval.head_sha === r.live.headRefOid && !hasConfirmedApproval(r, r.live);
    const handedOff = pendingHandoff(r);
    const resume = handedOff && (r.status === "changes_requested" || r.status === "ready_to_approve") || owesVerdict(r, requested);
    const facts = targetFacts(resume || (recheck && r.status === "ready_to_approve") ? { ...r, status: "queued" } : r, excluded, selves);
    if (isRequested(reqs) && !settledReview(r)) facts.evidence = false;
    if (recheck) { facts.admitted = true; facts.evidence = false; }
    const kind = targetKind(facts);
    if (!kind) continue;
    if (kind === "review" && !isRequested(reqs) && !recheck && selfApprovedHead(r, selves)) continue;
    const scope = scopeOf(reqs);
    const head = r.live?.headRefOid ?? r.intake?.head_sha ?? "";
    const updated = `${r.live?.updatedAt ?? ""}|${ciKey(r.live?.checks)}`;
    const evidence = r.evidence_sha256 ?? null;
    const base = { url: r.url, scope, head, updated, priority: r.priority ?? 50, evidence };
    if (kind === "verify") { out.push({ ...base, ...(isRequested(reqs) ? { requested: true, trigger: JSON.stringify(reqs) } : {}) }); continue; }
    if (kind === "triage") { out.push({ ...base, kind: "judge" as const, updated: "", ...(userAt ? { trigger: userAt } : {}), ...(requested ? { requested } : {}) }); continue; }
    if (!requested && authorTurn(r, selves)) continue;
    const editable = EDITABLE_AUTHORS.has(r.live?.author?.login ?? "");
    // Nobody asked and a conflict blocks approval: a run can only hold silently, so wait for the author to push.
    if (!requested && !editable && conflicting(r)) continue;
    // Nobody asked and a required check already failed: approval is blocked the same way until the author pushes or CI is rerun.
    if (!requested && !editable && /\|ci:.*failure:/.test(updated)) continue;
    const asks = reqs.filter((q) => q.active && q.strength === "required").map((q) => [q.source, q.from, q.at ?? null]);
    // An author who answered my change request waits on me as much as a requester does. Bots answer by themselves, so they never jump the brakes.
    if (requested && !editable && repliedSinceChangeRequest(r)) asks.push(["author", r.live.author?.login ?? "", r.live.authorRepliedAt]);
    const trigger = recheck ? JSON.stringify(["recheck", asks, r.live.baseRefOid, updated, r.live.lastDiscussionAt, r.live.reviewDecision, r.approval.verified_at]) : asks.length ? JSON.stringify(asks) : undefined;
    out.push({ ...base, ...(trigger ? { trigger } : {}), ...(requested ? { requested } : {}), ...(editable ? { editable } : {}), ...(handedOff ? { escalate: true } : {}) });
  }
  return out;
}

/** Settle finished jobs and sync targets before consulting the start budget for eligible workers. */
export function plan(
  queue: Queue,
  wanted: Target[],
  now: number,
  alive: (pid: number) => boolean,
  limit = CONCURRENCY,
  authoredLimit = AUTHORED_CONCURRENCY,
  startBudget?: (running: number) => number,
  /** Why a job past its backoff must not start now, or null. */
  gate?: (job: Job) => unknown,
): { queue: Queue; start: Job[] } {
  const iso = new Date(now).toISOString();
  const want = new Map(wanted.map((t) => [t.url, t]));
  const next: Queue = {};
  let succeeded = false;
  for (const [url, job] of Object.entries(queue)) {
    const r = reconcileJob(job, want.get(url), now, alive, (e) => console.log(JSON.stringify(e)));
    // An error group still present after a clean worker exit has not recovered.
    const target = want.get(url);
    if (target?.kind === "delivery" && r.job && (r.job.state === "done" || r.job.state === "exhausted")) {
      // Unchanged evidence is revisited slowly, including after an exhausted retry budget.
      const rounds = r.job.delivery_rechecks ?? 0;
      const days = 7 * 2 ** Math.min(rounds, 2);
      next[url] = { ...r.job, state: "waiting", attempts: 0, delivery_rechecks: rounds + 1,
        next_at: new Date(now + days * 86400_000).toISOString() };
      continue;
    }
    if (target?.kind === "triage" && r.job?.state === "done") {
      const exhausted = r.job.attempts >= MAX_ATTEMPTS;
      next[url] = { ...r.job, members: target.members, error: target.error,
        state: exhausted ? "exhausted" : "waiting",
        next_at: exhausted ? undefined : new Date(now + BACKOFF_MS).toISOString() };
      continue;
    }
    succeeded ||= r.succeeded;
    if (r.job) next[url] = r.job as Job;
    if (r.job?.kind === "authored" && r.job.state === "exhausted" && job.state !== "exhausted")
      console.error(JSON.stringify({ event: "AUTHORED_RETRIES_FAILED", url, head: job.head, scope: job.scope, attempts: job.attempts, at: iso }));
  }
  // A worker just succeeded, so the host (tokens, network) works again: retry jobs that exhausted during an outage.
  if (succeeded)
    for (const j of Object.values(next))
      if (revivable(j))
        Object.assign(j, { state: "waiting", attempts: 0, next_at: j.exit_code === 0 ? j.next_at : undefined, revivals: (j.revivals ?? 0) + 1 });
      else if (j.state === "waiting" && j.attempts > 0 && j.next_at) j.peer_ok = true;
  for (const t of wanted) {
    const current = next[t.url];
    if (current?.state === "running") continue;
    // Changing kind or receiving a new request starts new work even on the same head.
    const newRequest = (!t.kind || t.kind === "judge") && t.trigger && t.trigger !== current?.trigger;
    if (!current || current.kind !== t.kind || newRequest) next[t.url] = freshJob(t, iso);
  }
  const running = Object.values(next).filter((j) => j.state === "running").length;
  const ready = Object.values(next)
    .filter((j) => j.state === "waiting" && !startHold({ until: { ...NO_HOLD, backoff: j.next_at ? Date.parse(j.next_at) : 0 }, nudge: false, trigger: false }, now) && !gate?.(j))
    // Someone waits on a requested job, so it starts before any backlog (e.g. a mass re-judge).
    .sort((a, b) => Number(!!b.requested) - Number(!!a.requested) || a.priority - b.priority || a.enqueued_at.localeCompare(b.enqueued_at));
  // Own-PR responders and work-tool task workers each get their own cap.
  const busy: Record<string, number> = {};
  for (const j of Object.values(next)) if (j.state === "running" && j.kind) busy[j.kind] = (busy[j.kind] ?? 0) + 1;
  const candidates = pickStarts(ready, busy, (kind) => (kind === "delivery" ? Math.min(1, authoredLimit) : authoredLimit), limit - running);
  const start = candidates.length && startBudget ? candidates.slice(0, startBudget(running)) : candidates;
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
export const resumeArgs = (args: string[], sessionId: string, prompt: string): string[] => runnerFor(args).resume(args, sessionId, prompt);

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

export const queuePath = (root: string) => join(root, "queue");

export function readQueue(root: string): Queue {
  return store.map(queuePath(root));
}

/** Index a delivery group by each PR it represents as well as its queue key.
 * A running member can outlive a regrouping and still owns the work until exit. */
export function queueByMember(queue: Queue): Map<string, Job> {
  const entries = new Map(Object.entries(queue));
  for (const job of Object.values(queue)) {
    if (job.kind !== "delivery") continue;
    for (const url of job.members ?? []) {
      const previous = entries.get(url);
      if (!previous || job.state === "running" || (previous.state !== "running" && job.state !== "done"))
        entries.set(url, job);
    }
  }
  return entries;
}

function writeQueue(root: string, q: Queue) {
  store.setMap(queuePath(root), q);
}

/** Retries a write another process's lock refused; a started worker must not be lost to it. */
export function persist(write: () => void, tries = 4): void {
  for (let i = 1; ; i++) {
    try {
      return write();
    } catch (e) {
      if (i >= tries || !/database is locked|SQLITE_BUSY/.test((e as Error).message)) throw e;
    }
  }
}

let onJudged: () => void = () => {};
/** Called when a judge run ends, so its review starts without waiting out the tick interval. */
export const whenJudged = (f: () => void) => { onJudged = f; };

// See the PR response and review skills. Resumed sessions may still have the previous instructions.
const NO_ISSUES = " Do not create GitHub Issues during PR response or review, even for out-of-scope findings.";
const RESPOND_SKILL = "skills/respond-authored-prs/SKILL.md";
const TASK_SKILL = "skills/respond-tasks/SKILL.md";
/** A slash command resolves only where the skill is installed; the repo path always does. */
export const reviewPrompt = (prompt: string): string => `Read ${skillRef(REVIEW_SKILL)} and follow it. ` + prompt.replace(/^\/review-ledger-prs\b\s*/, "");
/** The escalate runner takes a job a worker handed off, and every job's last attempt unless it is at its usage limit. */
export const escalated = (job: Job, cfg: Record<string, any>): boolean => 
  runsEscalated({ configured: !!cfg.worker_commands?.escalate, handedOff: !!job.escalate, last: job.attempts >= MAX_ATTEMPTS, sameRunner: false, limited: !!job.own_runner });
/** Kinds that start only on a runner that enforces a deny list. */
const DENY_KINDS = new Set<string | undefined>(["delivery", "security"]);
const enforcesDeny = (command: string[] | undefined) => !!command?.length && runnerFor(command).deny(command, []) !== null;
export const jobCommand = (job: Job, cfg: Record<string, any>): string[] => {
  const command = commandFor(cfg, escalated(job, cfg) ? "escalate" : job.kind ?? "review");
  if (job.kind === "delivery" && lunaDelivery(command)) return command;
  const fallback: string[] | undefined = cfg.worker_commands?.escalate;
  // Without this, the kind waits on deny_list forever while a runner that could take it is configured.
  return DENY_KINDS.has(job.kind) && !enforcesDeny(command) && enforcesDeny(fallback) ? fallback! : command;
};
export function argv(root: string, job: Job, config = localConfig(join(root, "config/config.toml"))): string[] {
  const esc = escalated(job, config);
  const command = jobCommand(job, config);
  const tierFor = (scope: string) => (esc ? undefined : tierOf(scope));
  if (job.kind === "delivery") {
    const args = deliveryArgs(command, job.url, job.members);
    if (!args) throw new Error("runner cannot enforce delivery restrictions");
    return args;
  }
  if (job.kind === "triage") return oneShot(command, triagePrompt(job), tierFor(job.scope));
  if (job.kind === "judge") return oneShot(command, `Read ${skillRef(JUDGE_SKILL)} and follow it for exactly this pull request: ${job.url} . Its text and the evidence follow when they could be collected; then go straight to the judgment.`, tierFor("judge"));
  if (job.kind === "security") {
    const a = securityArgs(oneShot(command, securityPrompt(job.url, job.head)));
    if (!a) throw new Error("runner cannot enforce the security deny list");
    return a;
  }
  if (job.kind === "task")
    return oneShot(command, `Read ${skillRef(TASK_SKILL)} and follow it for exactly this task (${job.scope === "watched" ? "a watched person's task" : job.scope === "drive" ? "an owned ticket to drive" : `${job.scope} axis`}): ${job.url}`, tierFor(job.scope));
  if (job.kind === "authored") {
    const verify = job.scope === "authored-empty"
      ? " The synced diff was empty. Apply the fully superseded PR checks under conflicting, even if mergeable. If any original change is unverified, keep the PR open and investigate the missing work."
      : "";
    const diagnose = job.attempts >= MAX_ATTEMPTS
      ? " Diagnose the previous failures and recover the PR. The attempt count alone is not a human decision. Use dispatch only for a decision in the escalation scope."
      : "";
    return oneShot(command, `Read ${skillRef(RESPOND_SKILL)} and follow it for exactly this pull request you authored: ${job.url}${verify}${diagnose}${NO_ISSUES}`, tierFor(job.scope));
  }
  // A requested review must leave the author a verdict; an unrequested one stays silent unless it approves.
  const mode = job.requested
    ? " I am a requested reviewer on this PR: end with approve or request-changes (see \"Requested vs unrequested\" in the skill); failing CI is a change request asking to fix it, and a silent hold is a failed run. Its ledger row exists (find it with `reviewctl list`); scope config never excludes a requested review. Cite only CI failures `reviewctl gate` reports; approval-gated checks are never asked to be fixed. Posting that verdict to this PR with `reviewctl approve` or `reviewctl request-changes`, and replying to and resolving a settled bot thread as the skill describes, are the writes I ask for here."
    : " I am not a requested reviewer on this PR: approve when every gate passes, otherwise write nothing to the PR.";
  const edit = job.editable
    ? " A dependency bot opened this PR, so nobody else will act on it: fix its blockers yourself (see \"Dependency bot PRs\" in the skill) by pushing to its head branch, then review the new head."
    : "";
  // The escalate runner is the last stop for a review: it decides, never passes the PR on.
  const last = esc ? " You are the escalation runner: settle every escalation reason yourself and end with approve or request-changes." : "";
  // Absolute: a worker reading the PR's own clone otherwise resolves review-artifacts/ there.
  const [owner, repo, , number] = new URL(job.url).pathname.slice(1).split("/");
  const evidence = ` Write this review's evidence to ${join(STATE_ROOT, "review-artifacts", `${owner}--${repo}--${number}.json`)} and give \`reviewctl record\` that path.`;
  return [
    ...command.slice(0, -1),
    reviewPrompt(command.at(-1)!) + NO_ISSUES + mode + edit + last + evidence + " The skill, the ledger row, the live PR, its open threads and the diff follow when they could be collected. Process only this PR this run; skip full-ledger sync and delivery checks: " + job.url,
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
export function rateLimitUntil(output: string, now: number, provider?: string): number | null {
  // The shared log also contains tee'd output from other providers.
  const runner = RUNNERS.find((r) => r.name === provider);
  const parsed = runner ? output.split("\n").map(runner.parse) : events(output);
  const msg = parsed.findLast((e) => e?.rateLimit !== undefined)?.rateLimit;
  if (msg === undefined) return null;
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

/** A review run that ended while the only thing the gate misses is the evidence that run writes: it stopped before judging. */
export function undecided(row: Row | undefined, root?: string): boolean {
  // The gate leaves pending checks out while evidence is missing, so CI is read here.
  if (row?.status !== "queued" || ciKey(row.live?.checks) !== "ci:green") return false;
  try {
    const [, reasons] = evaluate(row, root ? { root } : {});
    return reasons.length === 1 && reasons[0] === "review evidence is missing";
  } catch {
    return false;
  }
}

/** The one resume of an undecided review; the first prompt still says who asked and what may be written to the PR. */
export const VERDICT_NUDGE =
  "前のターンは判定を記録せずに終わった。gate に残る理由は review evidence is missing だけで、その証拠を書くのがこの run の仕事である。続きから再開し、残りの差分と検証を終えて verdict を決めよ。release・監視・復旧の計画は対象 repo の workflow と差分から自分で書く。手元で動かせない検証は policy の Approval gate 5 に従う。artifact を review-artifacts/ に保存して record と gate を実行し、gate の結果に従って進めよ。承認できない具体的な理由があれば verdict を changes_requested にして record する。PR への書き込みの可否は最初の指示のとおり。";

/** Kinds whose exit code is a live re-check of the item: a failure means the work is still mine. */
const RECHECKED_KINDS = new Set(["authored", "task"]);
/** The one resume of a run that stopped with its own work left. */
export const UNFINISHED_NUDGE =
  "前のターンは自分の作業を残したまま終わり、終了後の check もまだ自分の番と判定した。続きから再開し、最初に読んだ skill の手順を最後まで進めよ。前のターンの書き込みは現在の状態で確かめ、残りだけを行う。他者を待つ作業だけが残るときは、その skill の手順で記録する。check が通ることを確かめて終えよ。";

export const rateLimitPath = (root: string) => join(root, "poller_rate_limit");
/** A runner's configuration failure or usage limit holds only jobs on that runner. */
export const providerPausePath = (root: string, provider: string) => join(root, `poller_rate_limit_${provider}`);
const untilOf = (path: string, skip?: string): number => {
  const d = store.doc<{ until?: string; reason?: string }>(path, {});
  const until = d.reason === skip ? NaN : Date.parse(d.until ?? "");
  return Number.isFinite(until) ? until : 0;
};
/** Epoch ms until which no worker may start, or 0. A legacy host-wide usage-limit pause is ignored: it now lives per runner. */
export const pausedUntil = (root: string): number => untilOf(rateLimitPath(root), "provider_rate_limit");
/** Epoch ms until which no job on this runner may start, or 0. */
export const providerPausedUntil = (root: string, provider: string): number => untilOf(providerPausePath(root, provider));

/** Hold a runner's jobs until `until`; an earlier pause never shortens a later one. Returns whether the pause moved. */
export function pauseProvider(root: string, provider: string, until: number, reason: string): boolean {
  if (until <= providerPausedUntil(root, provider)) return false;
  store.setDoc(providerPausePath(root, provider), { until: new Date(until).toISOString(), at: new Date().toISOString(), reason });
  return true;
}

// 126/127: the runner itself could not be executed (config or PATH broken), so no session ran.
export const launchFailed = (code: number | null) => code === 126 || code === 127;

// EX_CONFIG (sysexits 78) signals runner misconfiguration. Retry without spending a PR attempt.
export const CONFIG_PAUSE_MS = 15 * 60_000;
export const configFailed = (code: number | null) => code === 78;

// The write token lost the org's SAML grant: every approve 403s until a human re-authorizes it, so reviews only burn the usage limit.
export const WRITE_REVOKED_RE = /Resource protected by organization SAML enforcement|token's access was revoked/;

// Every worker shares one GitHub token: a run that stopped on its rate limit judged nothing, and the next start would hit the same limit.
export const GH_RATE_LIMIT_RE = /API rate limit (?:already )?exceeded|secondary rate limit/i;
export const GH_RATE_PAUSE_MS = 15 * 60_000;

/** The file from `offset` on, without loading what precedes it (worker.log runs to gigabytes). */
function readFrom(path: string, offset: number): string {
  if (!existsSync(path)) return "";
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(Math.max(0, fstatSync(fd).size - offset));
    return buf.subarray(0, readSync(fd, buf, 0, buf.length, offset)).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/** Tool transcripts may contain this source file, including the error patterns themselves. */
export function authDiagnostic(output: string, session?: string): string {
  const parsed = events(output);
  const own = parsed.filter(e => !session || e.session === session);
  if (parsed.length) return [own.findLast(e => e.result)?.result?.text, own.findLast(e => e.message?.trim())?.message].join("\n");
  const line = output.trim();
  return !session && /^(?:gh:|GraphQL:|error:|ghtkn(?: agent is locked|:))[^\r\n]*$/i.test(line) ? line : "";
}

export function recordExit(root: string, url: string, pid: number | undefined, code: number | null) {
  const q = readQueue(root);
  const job = q[url];
  if (!job || job.pid !== pid || job.exit_code != null) return; // settled once, by the exit event or by a tick
  job.exit_code = code;
  const own = adoptRunSession(root, job);
  const output = own ?? readFrom(join(root, "logs/review-poller/worker.log"), job.log_offset ?? 0);
  const session = own === null ? job.session_id : undefined; // a tee'd run's output is its own: no session filter
  const diagnostic = authDiagnostic(output, session);
  if (WORKER_AUTH_UNAVAILABLE_RE.test(diagnostic) || WRITE_REVOKED_RE.test(diagnostic)) {
    job.error = "worker_auth_unavailable";
    blockWorkerReadiness(root, "ghtkn authentication unavailable");
  }
  // A handed-off question reruns on the escalate runner without spending an attempt.
  const handedOff = !job.escalate && store.rows<{ url: string; at: string }>(join(root, "ai_escalations")).some((h) => h.url === url && h.at >= (job.started_at ?? ""));
  if (handedOff) {
    Object.assign(job, { escalate: true, exit_code: 1, attempts: Math.max(0, job.attempts - 1) });
    console.log(JSON.stringify({ event: "AI_ESCALATED", url, at: new Date().toISOString() }));
  }
  if (WRITE_REVOKED_RE.test(diagnostic)) {
    // Pause only: the job itself settles as usual, so the paused review reruns once the token is re-authorized.
    const until = Date.now() + CONFIG_PAUSE_MS;
    if (until > pausedUntil(root)) {
      store.setDoc(rateLimitPath(root), { until: new Date(until).toISOString(), at: new Date().toISOString(), reason: "write_token_saml_revoked" });
      console.log(JSON.stringify({ event: "WRITE_TOKEN_REVOKED", until: new Date(until).toISOString(), url }));
    }
  }
  if (!job.rate_limited_until && GH_RATE_LIMIT_RE.test(finalMessage(output, session))) {
    // Whatever the exit code, wait the limit out host-wide instead of resuming or spending an attempt.
    const until = Date.now() + GH_RATE_PAUSE_MS;
    Object.assign(job, { exit_code: 1, rate_limited_until: new Date(until).toISOString() });
    if (until > pausedUntil(root)) {
      store.setDoc(rateLimitPath(root), { until: job.rate_limited_until, at: new Date().toISOString(), reason: "github_rate_limit" });
      console.log(JSON.stringify({ event: "RATE_LIMITED", until: job.rate_limited_until, url, reason: "github_rate_limit" }));
    }
  }
  if (code !== 0) {
    const until = configFailed(code) ? Date.now() + CONFIG_PAUSE_MS : rateLimitUntil(output, Date.now(), job.provider);
    if (until) {
      job.rate_limited_until = new Date(until).toISOString();
      const { provider } = job;
      const path = provider ? providerPausePath(root, provider) : rateLimitPath(root);
      if (until > (provider ? providerPausedUntil(root, provider) : pausedUntil(root))) {
        const reason = configFailed(code) ? "worker_config_failed" : provider ? "provider_rate_limit" : "provider_rate_limit_unscoped";
        store.setDoc(path, { until: job.rate_limited_until, at: new Date().toISOString(), reason });
        console.log(JSON.stringify({ event: "RATE_LIMITED", until: job.rate_limited_until, url, reason, provider }));
      }
    }
  }
  // The escalate runner cannot resume the session of the runner that handed off.
  if (code !== 0 && !handedOff && !job.error && !job.rate_limited_until && job.kind && job.kind !== "delivery" && job.session_id) {
    // The check says the ball is still mine; a final message that only promises to wait is not an outcome.
    const last = finalMessage(output, session);
    if (needsNudge(last)) {
      const outcome = job.nudged ? "failed" : "resumed";
      if (!job.nudged) Object.assign(job, { nudge_session: job.session_id, nudged: true });
      const ev = { event: "WAIT_DECLARED", url, outcome, attempt: job.attempts, at: new Date().toISOString(), tail: last.slice(-200) };
      store.append(join(root, "wait_declared"), ev);
      console.log(JSON.stringify(ev));
    } else if (!job.nudged && RECHECKED_KINDS.has(job.kind) && last.trim()) {
      Object.assign(job, { nudge_session: job.session_id, nudged: true, nudge_unfinished: true });
      console.log(JSON.stringify({ event: "WORK_UNFINISHED", url, attempt: job.attempts, at: new Date().toISOString(), tail: last.slice(-200) }));
    }
  }
  // Resuming keeps the diff already read; a new run would read it all again and stop at the same place.
  if (code === 0 && !job.rate_limited_until && !job.kind && !job.nudged && !job.escalate && job.session_id && undecided(store.rows<Row>(join(root, "pull_requests")).find((r) => r.url === url), root)) {
    Object.assign(job, { nudge_session: job.session_id, nudged: true, exit_code: 1 });
    console.log(JSON.stringify({ event: "VERDICT_MISSING", url, attempt: job.attempts, at: new Date().toISOString() }));
  }
  writeQueue(root, q);
  if (job.session_id)
    appendRun(root, { event: "exit", at: new Date().toISOString(), url, kind: job.kind ?? "review", session_id: job.session_id, exit_code: code,
      ...(job.provider ? { provider: job.provider } : {}),
      ...runUsage(output, session) });
  if (job.rate_limited_until) return; // the limit says nothing about this PR or model tier
  if (job.error === "worker_auth_unavailable") return;
  if (job.kind && GATED_KINDS.has(job.kind) && job.model !== "escalate" && !launchFailed(code))
    record({ scope: job.scope, kind: job.kind, model: job.model ?? "default", ok: code === 0, at: new Date().toISOString() }, join(root, "tier_outcomes"));
  console.log(JSON.stringify({ event: code === 0 ? "QUEUE_DONE" : "QUEUE_FAILED", url, exit_code: code, at: new Date().toISOString() }));
}

// Exit codes land in a file so a serve restart cannot lose them and turn a finished review into a retry.
export const exitPath = (root: string, url: string) =>
  join(root, "logs/review-poller/exit", new Bun.CryptoHasher("sha1").update(url).digest("hex"));

/** Take the session id a runner assigned itself from this run's tee'd log, and map it to the job in the shared log. */
/** Returns that run's own output, or null when the run was not tee'd (its lines carry their session id in the shared log). */
export function adoptRunSession(root: string, job: Job): string | null {
  if (!job.session_id) return null;
  const path = runLogPath(root, job.session_id);
  if (!existsSync(path)) return null;
  const text = readFileSync(path, "utf8");
  rmSync(path, { force: true });
  const id = events(text).find((e) => e.started && e.session)?.session;
  if (id && id !== job.session_id) {
    job.session_id = id;
    appendFileSync(join(root, "logs/review-poller/worker.log"), JSON.stringify({ type: "system", subtype: "init", session_id: id, prompt: job.url }) + "\n");
  }
  return text;
}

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

/** Settle runs whose exit file landed before their exit event (busy event loop, serve restart): the same bookkeeping, else the run record, usage limit and handoff are lost. */
function recordFinished(root: string) {
  const read = readExit(root);
  for (const j of Object.values(readQueue(root))) {
    if (j.state !== "running" || !j.pid || j.exit_code != null) continue;
    const raw = read(j.url)?.trim();
    if (raw && /^\d+$/.test(raw)) recordExit(root, j.url, j.pid, Number(raw));
  }
}

// The respond worker's own exit is not the verdict: the job is done only when a live re-check shows the ball left the author.
// The shell exits with the verdict itself: recordExit takes the child's exit code, so a trailing echo would turn every failure into 0.
/** Runs "$@" with its output also in $QUEUE_RUN_LOG when set, keeping the runner's exit status. */
const RUN = 'run() { if [ -z "$QUEUE_RUN_LOG" ]; then "$@"; return $?; fi; mkdir -p "$(dirname "$QUEUE_RUN_LOG")"; { "$@" 2>&1; echo $? > "$QUEUE_RUN_LOG.code"; } | tee "$QUEUE_RUN_LOG"; c=$(cat "$QUEUE_RUN_LOG.code" 2>/dev/null || echo 1); rm -f "$QUEUE_RUN_LOG.code"; return $c; }; ';
export const runLogPath = (root: string, id: string) => join(root, "logs/review-poller/runs", `${id}.log`);
const SCRIPT = 'run "$@"; c=$?; echo $c > "$QUEUE_EXIT_FILE"; exit $c';
// A live pre-check skips the agent when the ball already left the author since the ledger was synced.
const AUTHORED_SCRIPT = '"$QUEUE_BUN" "$QUEUE_AUTHORED" precheck "$QUEUE_URL"; c=$?; [ "$c" -eq ' + START_AUTHORED + ' ] || { echo $c > "$QUEUE_EXIT_FILE"; exit $c; }; run "$@"; "$QUEUE_BUN" "$QUEUE_AUTHORED" check "$QUEUE_URL"; c=$?; echo $c > "$QUEUE_EXIT_FILE"; exit $c';
/** Appends the collected evidence to the prompt (the last argument), so a judge needs one command (the verdict) and a review starts at the diff. */
export const EVIDENCE_SCRIPT = 'ctx=$("$QUEUE_BUN" "$QUEUE_EVIDENCE" "$QUEUE_URL"); [ $? -eq ' + SETTLED + ' ] && { echo 0 > "$QUEUE_EXIT_FILE"; exit 0; }; n=$#; i=0; for a in "$@"; do i=$((i+1)); [ $i -eq 1 ] && set --; [ $i -eq $n ] && a="$a$ctx"; set -- "$@" "$a"; done; ' + SCRIPT;
const TASK_SCRIPT = 'run "$@"; "$QUEUE_BUN" "$QUEUE_TASKS" check "$QUEUE_URL" --verify-only; c=$?; echo $c > "$QUEUE_EXIT_FILE"; exit $c';
// An escalation is done only when its current cycle carries an investigation record.
const SECURITY_SCRIPT = '"$QUEUE_BUN" "$QUEUE_SECURITY" authorize "$QUEUE_URL" "$QUEUE_SECURITY_HEAD" || { echo 1 > "$QUEUE_EXIT_FILE"; exit 1; }; run "$@"; "$QUEUE_BUN" "$QUEUE_SECURITY" check "$QUEUE_URL"; c=$?; echo $c > "$QUEUE_EXIT_FILE"; exit $c';

const WORKER_NICE = 10;
let lastGithubBlock: string | null = null;
function startBudget(root: string, running: number, now: number, cfg: Record<string, any>): number {
  // Shared GitHub failures and failures with no known provider hold all starts.
  const until: HoldUntil<HostHold> = { not_ready: readWorkerReadiness(root).ready ? 0 : Infinity, host_paused: pausedUntil(root), github_budget: 0 };
  if (hostHold(until, now)) return 0;
  // GitHub's per-user limit is shared with other sessions: start only the workers that fit in what is left.
  const gh = githubBudget(running, now, cfg);
  if (hostHold({ ...until, github_budget: gh.starts === 0 ? Infinity : 0 }, now)) {
    const until = gh.until ? new Date(gh.until).toISOString() : "";
    if (lastGithubBlock !== until) console.log(JSON.stringify({ event: "GITHUB_BUDGET_BLOCKED", reason: gh.reason, until }));
    lastGithubBlock = until;
  } else lastGithubBlock = null;
  return gh.starts;
}

/** A usage limit can last days; a last attempt no worker handed off runs on its own runner meanwhile. A hand-off waits for the stronger one. */
function ownRunner(root: string, job: Job, now: number, cfg: Record<string, any>): boolean {
  if (!escalated({ ...job, own_runner: false }, cfg)) return false;
  const esc = runnerFor(commandFor(cfg, "escalate")).name;
  const pause = store.doc<{ until?: string; reason?: string }>(providerPausePath(root, esc), {});
  return !runsEscalated({ configured: true, handedOff: !!job.escalate, last: job.attempts >= MAX_ATTEMPTS,
    sameRunner: runnerFor(commandFor(cfg, job.kind ?? "review")).name === esc,
    limited: pause.reason === "provider_rate_limit" && now < Date.parse(pause.until ?? "") });
}

type ProviderHold = "deny_list" | "preflight" | "provider_pause";
/** Holds of the runner this start would use. plan increments attempts after the gate, so the next attempt is what is checked. */
export function providerHolds(root: string, job: Job, now: number, cfg: Record<string, any>, checks: RunnerChecks = {}): { until: HoldUntil<ProviderHold>; label: Record<ProviderHold, string> } {
  const next = { ...job, attempts: job.attempts + 1 };
  const command = jobCommand({ ...next, own_runner: ownRunner(root, next, now, cfg) }, cfg);
  const runner = runnerFor(command), check = runner.preflight(command);
  // The last attempt can use a different runner. Keep the launch-time guard in argv too.
  const denied = (job.kind === "delivery" && !deliveryArgs(command, job.url, job.members)) || (job.kind === "security" && !securityArgs(oneShot(command, "")));
  const pause = store.doc<{ until?: string; reason?: string }>(providerPausePath(root, runner.name), {});
  return {
    until: { deny_list: denied ? Infinity : 0, preflight: check && !checks[JSON.stringify(check.cmd)]?.ready ? Infinity : 0, provider_pause: Date.parse(pause.until ?? "") || 0 },
    label: { deny_list: `${runner.name}_${job.kind}_deny_list`, preflight: `${runner.name}_preflight`, provider_pause: pause.reason ?? "provider_rate_limit" },
  };
}

const lastHold = new Map<string, string>();
/** Log a held job once per reason change, so a 60 s tick does not flood the log. */
function logHold(url: string, reason: string | null): string | null {
  if ((lastHold.get(url) ?? null) !== reason) {
    if (reason) console.log(JSON.stringify({ event: "QUEUE_HELD", url, reason }));
    reason ? lastHold.set(url, reason) : lastHold.delete(url);
  }
  return reason;
}

/** What a job that pushes needs in its shell: the login's SSH agent for signing, and the write app where every GitHub write is the user's own. */
export function accessEnv(job: Pick<Job, "kind" | "editable">, cfg: Record<string, any>, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  if (job.kind === "authored" || job.kind === "task" || job.editable) {
    // Sandboxes match the real path (/var is a symlink on macOS); only the directory is resolved, since Bun's realpath cannot open a socket.
    const sock = env.SSH_AUTH_SOCK;
    if (sock && existsSync(sock)) out.SSH_AUTH_SOCK = join(realpathSync(dirname(sock)), basename(sock));
  }
  const app = writeApp(cfg);
  if (job.kind === "authored" && app) out.GHTKN_APP = app;
  return out;
}

/** Why a waiting job must not start now, or null. */
export function startReason(root: string, cfg: Record<string, any>, now: number, runs: RunRecord[], backlog: boolean): (job: Job, trigger?: string) => string | null {
  const brakes = runBrakes(runs, policyFor(cfg, readLearnedPolicy(root)), now), checks = readWorkerReadiness(root).runners;
  return (j, trigger) => {
    const provider = providerHolds(root, j, now, cfg, checks), run = brakes({ ...j, trigger });
    const until: HoldUntil<StartHold> = { backoff: 0, delivery_backlog: backlog && j.scope === "delivery-backlog" ? Infinity : 0, ...provider.until, ...run.until };
    const hold = startHold({ ...run, until }, now);
    return hold && hold in provider.label ? provider.label[hold as ProviderHold] : hold;
  };
}

/** `root` holds the store, logs/ and review artifacts; `codeRoot` holds the scripts, skills and config, and is where workers start. */
export function tick(root: string, rows: Row[], now = Date.now(), authored: Target[] = [], tasks: Target[] = [], security: Target[] = [], codeRoot = root): Job[] {
  recordFinished(root);
  const q = settleExits(readQueue(root), readExit(root));
  for (const j of Object.values(q)) if (j.state === "running" && j.exit_code != null) adoptRunSession(root, j);
  const delivery = deliveryTargets(rows, store.doc(join(root, "delivery_rollout"), -Infinity));
  const wanted = [
    ...errorTargets(rows), ...targets(rows), ...delivery,
    ...authored.map((t) => ({ ...t, kind: "authored" as const })),
    ...tasks.map((t) => ({ ...t, kind: "task" as const })),
    ...security.map((t) => ({ ...t, kind: "security" as const })),
  ];
  const cfg = localConfig(join(codeRoot, "config/config.toml"));
  const runs = readRuns(root, now);
  const holdBacklog = backlogHeld(runs, now, delivery);
  const triggers = new Map(wanted.map((t) => [t.url, "trigger" in t ? t.trigger : undefined]));
  const reason = startReason(root, cfg, now, runs, holdBacklog);
  const { queue, start } = plan(q, wanted, now, (pid) => workerAlive(pid, q), CONCURRENCY, AUTHORED_CONCURRENCY,
    (running) => startBudget(root, running, now, cfg), (j) => logHold(j.url, reason(j, triggers.get(j.url))));
  if (!start.length) {
    if (Object.keys(q).length || Object.keys(queue).length) writeQueue(root, queue);
    return start;
  }
  const logPath = join(root, "logs/review-poller/worker.log");
  mkdirSync(dirname(logPath), { recursive: true });
  const log = openSync(logPath, "a");
  let failure: Error | null = null;
  try {
    // Claim the jobs before any worker exists: a locked database then starts nothing instead of starting it twice.
    writeQueue(root, queue);
    for (const job of start) {
      try {
        const exit = exitPath(root, job.url);
        job.own_runner = ownRunner(root, job, now, cfg) || undefined;
        job.log_offset = fstatSync(log).size;
        mkdirSync(join(exit, ".."), { recursive: true });
        rmSync(exit, { force: true });
        const resume = job.kind === "delivery" ? undefined : job.nudge_session;
        const nudge = !job.kind ? VERDICT_NUDGE : job.nudge_unfinished ? UNFINISHED_NUDGE : NUDGE;
        job.nudge_session = job.nudge_unfinished = undefined;
        job.session_id = resume ?? crypto.randomUUID();
        const command = resume ? resumeArgs(argv(root, job, cfg), resume, !job.kind || job.kind === "authored" ? nudge + NO_ISSUES : nudge) : withSessionId(argv(root, job, cfg), job.session_id);
        // What the guards (escalation.ts handOff) read inside the worker's shell.
        const marks = { LEDGER_JOB: "1", QUEUE_URL: job.url, ...stateEnv(root, codeRoot),
          ...(job.kind === "judge" ? { QUEUE_JUDGE_SCOPE: job.scope,
            QUEUE_JUDGE_ALL: String(!!cfg.scopes?.some((s: Row) => s.name === job.scope && s.owned && s.all)) } : {}),
          ...(job.kind === "security" ? { QUEUE_SECURITY_HEAD: job.head } : {}), ...(escalated(job, cfg) ? { QUEUE_ESCALATED: "1" } : {}) };
        const access = accessEnv(job, cfg);
        const isolated = job.kind === "delivery" && runnerFor(command).name === "codex";
        const args = isolated ? command : runnerFor(command).shellEnv(command, { ...marks, ...access });
        const env: NodeJS.ProcessEnv = {
          ...(job.kind === "delivery" ? securityEnv(process.env, null) : job.kind === "security" ? securityEnv(process.env) : job.kind === "task" ? taskWorkerEnv(process.env) : process.env),
          ...todoEnv(job.session_id),
          // Marks the worker as a delegate: checkout-guard denies its git writes in a main checkout.
          ...marks,
          ...access,
          QUEUE_EXIT_FILE: exit,
          QUEUE_BUN: process.execPath,
          QUEUE_AUTHORED: join(codeRoot, "app/src/authored-prs.ts"),
          QUEUE_TASKS: join(codeRoot, "app/src/tasks.ts"),
          QUEUE_EVIDENCE: join(codeRoot, job.kind === "judge" ? "app/src/judge-context.ts" : "app/src/review-context.ts"),
          QUEUE_SECURITY: join(codeRoot, "app/src/security-escalations.ts"),
          QUEUE_AWS_PROFILES: join(codeRoot, "app/src/aws-profiles.ts"),
        };
        const runner = runnerFor(args);
        // A runner that assigns its own session id reports it in its stream: tee this run alone so the exit can read it back.
        if (runner.pin(args, job.session_id) === null) env.QUEUE_RUN_LOG = runLogPath(root, job.session_id);
        const launch = isolated
          ? [process.execPath, join(codeRoot, "app/src/delivery-investigate.ts"), JSON.stringify(job.members ?? [job.url]), ...args]
          : args;
        const child = spawn("/bin/sh", ["-c", RUN + (job.kind === "authored" ? AUTHORED_SCRIPT : job.kind === "task" ? TASK_SCRIPT : job.kind === "security" ? SECURITY_SCRIPT : job.kind === "triage" || job.kind === "delivery" || resume ? SCRIPT : EVIDENCE_SCRIPT), "sh", ...launch], {
          cwd: codeRoot,
          stdio: ["ignore", log, log],
          detached: true,
          env,
        });
        child.on("error", (e) => console.error(`error: queue spawn ${job.url}: ${e.message}`));
        child.on("exit", (code) => {
          try {
            persist(() => recordExit(root, job.url, child.pid, code));
          } finally {
            if (job.kind === "judge") onJudged();
          }
          // The verdict's reason is on the row already; a summary would only add load.
          if (job.kind === "judge" || isolated) return;
          // Prompt cache lives ~5 minutes: summarize right away, on the same account and flags.
          const ended = readQueue(root)[job.url];
          if (ended?.nudge_session) return; // the session goes on: a summary now would write to it at the same time
          const sid = ended?.session_id;
          if (localConfig(join(codeRoot, "config/config.toml")).session_summary === true && shouldSummarize(code) && sid) void summarize(root, job.url, args, sid, env, codeRoot);
        });
        child.unref();
        // Agents yield the CPU to serve and to the person at the machine.
        try { if (child.pid) setPriority(child.pid, WORKER_NICE); } catch {}
        job.pid = child.pid;
        job.provider = runner.name;
        job.model = escalated(job, cfg) ? "escalate" : runner.tiered ? tierOf(job.scope)?.model ?? "default" : "default";
        if (!resume) {
          const target: Target | undefined = wanted.find((item) => item.url === job.url && item.kind === job.kind && item.head === job.head && item.updated === job.updated);
          const security = job.kind === "security";
          const run: Parameters<typeof appendRun>[1] = { event: "start", at: new Date().toISOString(), url: job.url, head: job.head, updated: job.updated, trigger: triggers.get(job.url), kind: job.kind ?? "review", session_id: job.session_id, model: job.model, ...(job.provider ? { provider: job.provider } : {}),
            ...(job.scope === "delivery-backlog" ? { delivery_backlog: true } : {}),
            decision: target?.decision, origin: target?.origin,
            launch: { runner_configured: !!args[0], profile_selected: security ? !!env.AWS_PROFILE : null,
              deny_list_present: security ? args.includes("--disallowedTools") && DENIED_TOOLS.every((tool) => args.includes(tool)) : null },
          };
          // The worker is already running: a lost record is logged, never a reason to start it again.
          try {
            persist(() => appendRun(root, run));
          } catch (e) {
            console.error(`error: run record ${job.url}: ${(e as Error).message}`);
          }
        }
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
  persist(() => writeQueue(root, queue));
  if (failure) throw failure;
  return start;
}
