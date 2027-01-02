#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { observationHold, productionActions, type ProductionAction } from "../../app/src/deliveryctl.ts";
import { directRequestsEnabled } from "../../app/src/review-requests.ts";
import { holds } from "../../app/src/doctor-holds.ts";
import { closeFailure, readAuthored, readDecisions } from "../../app/src/authored-prs.ts";
import { readLedger } from "../../app/src/ledger.ts";
import { localConfig, org } from "../../app/src/lib/org.ts";
import { STATE_ROOT } from "../../app/src/lib/paths.ts";
import { doc, updateMap } from "../../app/src/lib/store.ts";
import { readWorkerReadiness } from "../../app/src/lib/token-sso.ts";
import { backlogHeld } from "../../app/src/delivery-work.ts";
import { policyFor, readLearnedPolicy, readRuns, runGate } from "../../app/src/lib/run-budget.ts";
import { AUTHORED_CONCURRENCY, CONCURRENCY, pausedUntil, providerHolds, pidAlive, queueByMember, readQueue, type Job, type Queue } from "../../app/src/queue.ts";
import { activityMs, groups, issuePath, readTasks, taskTargets, unsourcedTasks, type TaskRow } from "../../app/src/tasks.ts";
import { stalled as stalledJobs } from "../../app/src/scheduler.ts";

const root = STATE_ROOT;
// Only serve is a launchd agent; it runs the syncs and pollers (app/src/scheduler.ts), checked as `job_stalled`.
const jobs = ["reviewctl-serve"];
function serviceLabels() {
  const config = localConfig();
  if (!config.launchd_label_prefix) throw new Error("Set launchd_label_prefix in config/config.toml");
  return new Map(jobs.filter(job => !config.disabled_jobs?.includes(job))
    .map(job => [job, config.launchd_label_prefix + "." + job]));
}
const domain = () => `gui/${process.getuid!()}`;
const run = (cmd: string, ...args: string[]) => spawnSync(cmd, args, { encoding: "utf8" });
const emit = (fact: unknown) => console.log(JSON.stringify(fact));
function serviceState(label: string) {
  return run("launchctl","print",domain() + "/" + label).stdout?.match(/^\tstate = (.+)$/m)?.[1].trim() ?? "missing";
}
interface Item { production_action?: ProductionAction; intake_disabled?: boolean; observation_hold?: string | null; source: string; status: string; since: string | null; last_error?: string | null }
export function owedTasks(rows: TaskRow[], now = Date.now()): Map<string, Item> {
  const items = new Map<string, Item>(), gs = groups(rows), by = new Map(rows.map(r => [r.id, r]));
  for (const { url: id } of taskTargets(rows, now)) {
    const r = by.get(id)!;
    const times = [id, ...gs.get(id)!.members].flatMap(key => {
      const m = by.get(key)!;
      return [activityMs(m.activity), ...[m.progress_at, m.recorded_at, m.answer?.at, m.intake_at,
        m.owes?.since, m.replied?.at, m.follow_up_at].map(t => Date.parse(t ?? ""))];
    }).filter(t => Number.isFinite(t) && t <= now);
    items.set(id, { source: "task", status: r.ball, since: times.length ? new Date(Math.max(...times)).toISOString() : null });
  }
  return items;
}

export function owedReview(r: Record<string, any>): boolean {
  if (r.status === "recovering" || (r.status !== "completed" && r.delivery?.investigation)) return true;
  return ["queued", "error", "approval_pending_verification"].includes(r.status) &&
    (r.live?.state ?? "OPEN") === "OPEN" && !r.live?.isDraft;
}

export function owedLedger(rows: Record<string, any>[]) {
  const items = new Map<string,Item>();
  const actions = productionActions(rows);
  const members = new Set(actions.flatMap(a => a.members));
  for (const action of actions)
    items.set(action.members[0], { source:"ledger", status:action.reason, since:null, production_action:action });
  for (const r of rows) if (!members.has(r.url) && owedReview(r))
    items.set(r.url,{ source:"ledger", observation_hold:observationHold(r), status:r.status, since:r.live?.updatedAt || r.added_at || null, last_error:r.last_error ?? null });
  return items;
}

function owed() {
  const rows = readLedger(join(root,"pull_requests"));
  const items = owedLedger(rows);
  const ledger = new Map(rows.map(r => [r.url,r]));
  const intake_disabled = !directRequestsEnabled();
  const search = run("gh","search","prs","user-review-requested:@me","--state=open","--json","url,updatedAt,isDraft","--limit","200");
  if (search.status !== 0 || !search.stdout.trim())
    items.set("github:review-requested",{ source:"github", status:"gh search failed", since:null });
  else for (const p of JSON.parse(search.stdout)) {
    if (!p.isDraft && !items.has(p.url)) items.set(p.url,{ source:"github", intake_disabled, status:`requested; ledger=${ledger.get(p.url)?.status ?? "absent"}`, since:p.updatedAt });
  }
  for (const r of readAuthored()) if (["mine_changes_requested","mine_ready_to_merge"].includes(r.status))
    items.set(r.url,{ source:"authored", status:r.status, since:r.updated_at ?? null });
  if (localConfig().tasks_respond === true) for (const [key, task] of owedTasks(readTasks())) items.set(key, task);
  return items;
}
export function stalled(job: Job | undefined, changed: string | null, now: number, grace: number) {
  const since = Date.parse(changed ?? "");
  if (job?.state === "running" && job.pid && pidAlive(job.pid)) return false;
  if (job?.state === "waiting") {
    const times = [job.next_at, job.enqueued_at, job.finished_at, job.rate_limited_until];
    if (times.some(t => Date.parse(t ?? "") > now - grace)) return false;
  }
  if (job?.state === "done" && Date.parse(job.finished_at ?? "") >= since) return false;
  return !(now - since < grace);
}
function scan(hours: number) {
  const now = Date.now(), held = holds(), facts: unknown[] = [];
  for (const label of serviceLabels().values()) {
    const state = serviceState(label);
    if (!["running","not running"].includes(state)) facts.push({ kind:"service", label, state });
  }
  for (const j of stalledJobs(root, localConfig(), now)) facts.push({ kind:"job_stalled", job:j.name, last_start:j.last });
  for (const r of unsourcedTasks(readTasks()))
    facts.push({ kind:"task_source_missing", item:r.id, source:r.source, status:r.ball, last_sync:r.synced_at, closes_with_issue:issuePath(r.url) !== null });
  const health = doc<Record<string, any>>(join(root,"worker_health"), {});
  if (health.failing_since) facts.push({ kind:"worker_failing", since:health.failing_since, reason:health.reason ?? null });
  const queue = readQueue(root);
  const byMember = queueByMember(queue), reported = new Set<Job>();
  const cfg = localConfig(), checks = readWorkerReadiness(root).runners;
  const providerPaused = (job: Job) => {
    const { until, label } = providerHolds(root, job, now, cfg, checks);
    return label.provider_pause === "provider_rate_limit" && !until.deny_list && !until.preflight && now < until.provider_pause;
  };
  const runs = readRuns(root, now), gate = runGate(runs, policyFor(cfg, readLearnedPolicy(root)), now);
  const backlog = backlogHeld(runs, now, Object.values(queue).filter(j => j.kind === "delivery"));
  const running = Object.values(queue).filter(j => j.state === "running" && j.pid && pidAlive(j.pid));
  const paused = pausedUntil(root) > now;
  const decisions = readDecisions();
  const failures = new Set<string>();
  for (const row of readAuthored()) {
    const failure = closeFailure(row, decisions);
    if (failure) { facts.push(failure); failures.add(row.url); }
  }
  for (const [key,item] of owed()) {
    if (failures.has(key)) continue;
    if (key.startsWith("https://github.com/") && !key.startsWith(`https://github.com/${org()}/`)) continue;
    if (item.production_action) {
      facts.push(item.production_action);
      continue;
    }
    if (item.intake_disabled) {
      facts.push({ kind:"intake_disabled", item:key, status:item.status, reason:"direct_requests=false" });
      continue;
    }
    if (item.observation_hold) {
      facts.push({ kind:"delivery_read_access", item:key, status:item.status, reason:item.observation_hold });
      continue;
    }
    const job = byMember.get(key);
    if (Object.hasOwn(held,key) || !stalled(job,item.since,now,hours*3600000)) continue;
    if (job?.state === "waiting" && (paused || gate(job) || providerPaused(job) ||
        (backlog && job.scope === "delivery-backlog") || running.length >= CONCURRENCY ||
        (job.kind && running.filter(j => j.kind === job.kind).length >= (job.kind === "delivery" ? 1 : AUTHORED_CONCURRENCY)))) continue;
    if (job && reported.has(job)) continue;
    if (job) reported.add(job);
    const fields = ["url","members","state","attempts","revivals","peer_ok","exit_code","started_at","finished_at","next_at","session_id","pid"] as const;
    facts.push({ kind:"stalled", item:key, ...item, job:job ? Object.fromEntries(fields.map(k => [k,job[k] ?? null])) : null });
  }
  if (!facts.length) facts.push({ kind:"healthy", owed_checked:true });
  facts.forEach(emit);
}
export function resetJobs(queue: Queue, urls: string[]) {
  const byMember = queueByMember(queue), reset = new Set<Job>();
  for (const url of urls) {
    const job = byMember.get(url);
    if (!job) { emit({ skip:url, reason:"no queue job; the gap is upstream (intake, ledger status, targets)"}); continue; }
    if (reset.has(job) || (job.state === "running" && job.pid && pidAlive(job.pid))) continue;
    reset.add(job);
    job.state = "waiting";
    job.attempts = 0;
    for (const key of ["peer_ok","next_at","pid","exit_code"] as const) delete job[key];
  }
}
async function revive(urls: string[], execute: boolean) {
  emit({ action: execute ? "revive" : "would_revive", urls });
  if (!execute || !urls.length) return;
  const serve = serviceLabels().get("reviewctl-serve");
  if (!serve) throw new Error("reviewctl-serve is disabled");
  const dom = domain(), label = dom + "/" + serve;
  const stopped = run("launchctl","bootout",label);
  if (stopped.error) throw stopped.error;
  if (stopped.status !== 0) throw new Error("Could not stop " + label + ": " + stopped.stderr.trim());
  for (let i = 0; i < 30 && run("launchctl","print",label).status === 0; i++) await Bun.sleep(1000);
  if (run("launchctl","print",label).status === 0) throw new Error("reviewctl-serve is still running");
  try {
    updateMap<Job>(join(root,"queue"), queue => {
      if (!Object.keys(queue).length) throw new Error("queue is missing");
      resetJobs(queue as Queue,urls);
      return queue;
    });
  } finally {
    const boot = run("launchctl","bootstrap",dom,join(homedir(),"Library/LaunchAgents",serve + ".plist"));
    emit({ server:serviceState(serve), bootstrap_error:boot.error?.message || boot.stderr?.trim() || null });
    if (boot.status !== 0) process.exitCode = 1;
  }
}
if (import.meta.main) {
  const [cmd,...args] = process.argv.slice(2);
  if (cmd === "scan") {
    const i = args.indexOf("--grace-hours"), hours = i < 0 ? 1 : Number(args[i+1]);
    if (!Number.isFinite(hours)) throw new Error("--grace-hours requires a number");
    scan(hours);
  } else if (cmd === "revive") await revive(args.filter(x => !x.startsWith("--")),args.includes("--execute"));
  else { console.error("Usage: bun skills/doctor/doctor.ts scan [--grace-hours N] | revive [--execute] URL ..."); process.exitCode = 1; }
}
