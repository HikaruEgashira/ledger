#!/usr/bin/env bun
// Record and close merge-to-release delivery lifecycle receipts.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { localConfig } from "./lib/org.ts";
import * as store from "./lib/store.ts";
import { dirname, isAbsolute, join } from "node:path";
import { type Program, runProgram } from "./lib/cli.ts";
import {
  exec,
  ExitCode,
  isObj,
  isInt,
  MINUTE,
  type Micros,
  nowMicros,
  type Obj,
  parseTime,
  ReviewCtlError,
  rstripSlash,
  sha256,
  timestamp,
  withLedgerLock,
  stableStringify,
} from "./lib/util.ts";
import {
  DEFAULT_LEDGER,
  UNAVAILABLE_RE,
  compareReceipts,
  compareReleaseRuns,
  deliveryPlanDigest,
  deriveDeliveryStatus,
  findRow,
  isSha,
  POST_MERGE_STATUSES,
  printJson,
  resolveReal,
  readLedger,
  RECOVERY_HUMAN_REASON_CODES,
  rejectedWriteStatus,
  requireStringList,
  resolveArtifactPath,
  ROOT,
  runGh,
  SCHEMA_VERSION,
  validateDeliveryPlan,
  within,
  writeLedger,
  ghWrite,
} from "./reviewctl/core.ts";

export interface Args {
  ledger: string;
  auto?: boolean;
  url: string;
  correction: string;
  receipt: string;
  reviewer: string;
  reason_code: string;
  detail: string;
  dispatch_sha256: string;
  evidence: string;
  execute?: boolean;
}

const RECEIPT_TYPES = new Set(["release", "observation", "incident", "recovery", "postmortem"]);
const RECOVERY_STRATEGIES = new Set(["rollback", "feature-flag", "hotfix", "compatibility", "redeploy"]);
const POST_MERGE_DISPATCH_STATUSES = new Set([...POST_MERGE_STATUSES].filter((s) => s !== "completed"));
const DAY_MS = 24 * 60 * 60_000;
const RELEASE_WAIT_MS = 7 * DAY_MS;
const EVIDENCE_GRACE_MS = 3 * DAY_MS;

// A successful release or recovery starts its own observation window. Neither a
// later sync nor a repeated blocker moves the deadline.
export function timeoutReason(row: Obj, now = Date.now()): string | null {
  if (row.status === "recovering") return null;
  const d = row.delivery ?? {};
  const p = row.approval?.delivery_plan;
  const entries: Obj[] = Array.isArray(d.receipts) ? d.receipts : [];
  const times = (values: unknown[]) => values.map((v) => Date.parse(String(v))).filter(Number.isFinite);
  const successes = entries.filter((e) => (e?.type === "release" || e?.type === "recovery") && e.status === "succeeded");
  const anchor = Math.max(...times(successes.flatMap((e) => [e.observed_at, e.recorded_at])));
  if (Number.isFinite(anchor)) {
    const minutes = p?.monitoring?.window_minutes;
    const window = Number.isInteger(minutes) && minutes >= 30 && minutes <= 10080 ? minutes : 10080;
    return now > anchor + window * 60_000 + EVIDENCE_GRACE_MS
      ? "delivery evidence incomplete 3 days after the release or recovery monitoring window" : null;
  }
  const start = Math.max(...times([d.merge?.merged_at, d.plan_correction?.recorded_at,
    ...entries.filter((e) => e?.type === "release" && e.status === "started").map((e) => e.observed_at)]));
  const waitingSince = Number.isFinite(start) ? start : Date.parse(d.merge?.detected_at ?? row.added_at);
  if (now <= waitingSince + RELEASE_WAIT_MS) return null;
  return d.missing_workflow ? "release workflow still missing after 7 days without correction"
    : "no successful release receipt within 7 days";
}
/** Receipts that require incident and recovery evidence. A failed release is exempt only when it is proven not to have
 * reached production, a later release succeeded, and no incident or recovery was recorded. Recording has already bound
 * every release to the plan and checked that a success contains the merge commit. */
function adverseReceipts(receipts: Obj[]): Obj[] {
  const handled = receipts.some((r) => r.type === "incident" || r.type === "recovery");
  const harmless = (failed: Obj) => !handled && failed.deploy_not_started === true &&
    receipts.some((r) => r.type === "release" && r.status === "succeeded" && compareReceipts(r, failed) > 0);
  return receipts.filter((r) =>
    (r.type === "release" && r.status === "failed" && !harmless(r)) ||
    (r.type === "observation" && r.status === "degraded") ||
    r.type === "incident");
}

let root = ROOT;
let defaultLedger = DEFAULT_LEDGER;
/** Test hook: relocate the workspace root (artifacts, repositories, default ledger). */
export function setRoot(path: string): void {
  root = path;
  defaultLedger = join(path, "pull_requests");
}

const fail = (message: string): never => {
  throw new ReviewCtlError(message);
};
const future = (t: Micros) => t > nowMicros() + MINUTE;
const time = (value: unknown): Micros => parseTime(value);

function nonempty(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) fail(`${field} must be a non-empty string`);
  return value as string;
}

function stringList(value: unknown, field: string): string[] {
  requireStringList(value, field);
  return value as string[];
}

function mergeInfo(row: Obj): [string, Micros] {
  const merge = (row.delivery || {}).merge || {};
  if (!isSha(merge.commit_sha)) fail("a verified merge commit is required");
  const mergedAt = time(merge.merged_at);
  if (future(mergedAt)) fail("merge timestamp is in the future");
  return [merge.commit_sha, mergedAt];
}

function approvedPlan(row: Obj): Obj {
  const approval = row.approval;
  if (!isObj(approval)) fail("a frozen approval delivery plan is required");
  const plan = approval.delivery_plan;
  if (!isObj(plan) || typeof approval.delivery_plan_sha256 !== "string")
    fail("the frozen approval delivery plan is incomplete");
  if (!isSha(approval.base_sha) || !isSha(approval.head_sha)) fail("the frozen approval refs are invalid");
  validateDeliveryPlan(plan);
  if (deliveryPlanDigest(plan) !== approval.delivery_plan_sha256)
    fail("the frozen approval delivery plan was modified");
  return plan;
}

function readBound(entry: Obj, kind: string, workspace = root): unknown {
  const rel = entry.path;
  if (typeof rel !== "string" || typeof entry.sha256 !== "string") fail(`${kind} entry is incomplete`);
  const path = resolveReal(isAbsolute(rel) ? rel : join(workspace, rel));
  if (within(workspace, path) === null) fail(`${kind} path escapes workspace`);
  let payload: Buffer;
  let value: unknown;
  try {
    payload = readFileSync(path);
    value = JSON.parse(payload.toString("utf8"));
  } catch (e) {
    return fail(`cannot read ${kind} ${rel}: ${(e as Error).message}`);
  }
  if (sha256(payload) !== entry.sha256) fail(`${kind} changed: ${rel}`);
  return value;
}

function validatePlanCorrection(correction: unknown, row: Obj, previous: Obj): Obj {
  if (!isObj(correction)) fail("delivery plan correction must be an object");
  const c = correction as Obj;
  const required = [
    "schema_version", "url", "type", "observed_at", "merge_sha", "approval_base_sha",
    "approval_head_sha", "previous_delivery_plan_sha256", "reason_code", "delivery_plan", "evidence",
  ];
  const missing = required.filter((k) => !(k in c)).sort();
  if (missing.length) fail("delivery plan correction missing: " + missing.join(", "));
  if (c.schema_version !== SCHEMA_VERSION) fail("unsupported delivery plan correction schema_version");
  if (rstripSlash(String(c.url)) !== row.url) fail("delivery plan correction URL does not match the ledger");
  if (c.type !== "delivery_plan_correction") fail("invalid delivery plan correction type");
  const observed = time(c.observed_at);
  const [mergeSha, mergedAt] = mergeInfo(row);
  if (future(observed)) fail("delivery plan correction timestamp is in the future");
  if (observed < mergedAt) fail("delivery plan correction predates the merge");
  if (c.merge_sha !== mergeSha) fail("delivery plan correction merge SHA does not match");
  const approval = row.approval || {};
  if (c.approval_base_sha !== approval.base_sha || c.approval_head_sha !== approval.head_sha)
    fail("delivery plan correction approval refs do not match");
  const previousDigest = deliveryPlanDigest(previous);
  if (c.previous_delivery_plan_sha256 !== previousDigest)
    fail("delivery plan correction does not match the frozen plan");
  if (c.reason_code !== "incorrect-release-path") fail("unsupported delivery plan correction reason");
  stringList(c.evidence, "delivery plan correction evidence");
  const effective = c.delivery_plan;
  validateDeliveryPlan(effective);
  if (deliveryPlanDigest(effective) === previousDigest) fail("delivery plan correction does not change the plan");
  if (effective.release.environment !== previous.release.environment)
    fail("delivery plan correction cannot change the release environment");
  if (stableStringify(effective.monitoring) !== stableStringify(previous.monitoring))
    fail("delivery plan correction cannot change monitoring requirements");
  for (const field of ["preferred_strategy", "human_boundaries"])
    if (JSON.stringify(effective.recovery[field]) !== JSON.stringify(previous.recovery[field]))
      fail(`delivery plan correction cannot change recovery ${field}`);
  return effective;
}

// Older ledgers have a single correction made before any receipt. New entries
// also pin the receipt count so equal timestamps cannot move a receipt across plans.
function plans(row: Obj, workspace = root) {
  let current = approvedPlan(row);
  const d = row.delivery ?? {};
  const prior = d.prior_plan_corrections ?? [];
  if (!Array.isArray(prior) || (prior.length && !d.plan_correction)) fail("invalid delivery plan correction history");
  const byReceipt: Obj[] = [];
  let activeFrom = 0;
  for (const entry of d.plan_correction == null ? [] : [...prior, d.plan_correction]) {
    if (!isObj(entry)) fail("delivery plan correction entry is invalid");
    const effective = validatePlanCorrection(readBound(entry, "delivery plan correction", workspace), row, current);
    const count = entry.receipt_count ?? 0;
    if (entry.previous_delivery_plan_sha256 !== deliveryPlanDigest(current) ||
        entry.effective_delivery_plan_sha256 !== deliveryPlanDigest(effective) ||
        !Number.isSafeInteger(count) || count < byReceipt.length || count > (d.receipts?.length ?? 0))
      fail("delivery plan correction ledger binding is invalid");
    while (byReceipt.length < count) byReceipt.push(current);
    if (effective.release.mode !== current.release.mode || effective.release.identifier !== current.release.identifier)
      activeFrom = count;
    current = effective;
  }
  return { current, byReceipt, activeFrom };
}

function validateCommon(receipt: unknown, url: string, mergeSha: string, mergedAt: Micros): [string, Micros] {
  if (!isObj(receipt)) fail("delivery receipt must be an object");
  const r = receipt as Obj;
  const missing = ["schema_version", "url", "type", "observed_at", "merge_sha"].filter((k) => !(k in r)).sort();
  if (missing.length) fail("delivery receipt missing: " + missing.join(", "));
  if (r.schema_version !== SCHEMA_VERSION) fail("unsupported delivery receipt schema_version");
  if (rstripSlash(String(r.url)) !== url) fail("delivery receipt URL does not match the ledger");
  if (!RECEIPT_TYPES.has(r.type)) fail("invalid delivery receipt type");
  const observed = time(r.observed_at);
  if (future(observed)) fail("delivery receipt timestamp is in the future");
  if (observed < mergedAt) fail("delivery receipt predates the merge");
  if (r.merge_sha !== mergeSha) fail("delivery receipt merge SHA does not match");
  return [r.type, observed];
}

function repositoryPath(row: Obj): string {
  let path = join(root, "repositories", row.repository);
  if (!existsSync(join(path, ".git"))) path = join(homedir(), "ghq", "github.com", row.repository);
  if (!existsSync(join(path, ".git")))
    fail(`local repository is unavailable: ${path}; create an authenticated checkout with standard Git tooling`);
  return path;
}

function git(args: string[], timeoutSec: number) {
  const r = exec(["git", ...args], { timeoutMs: timeoutSec * 1000 });
  if (r.timedOut) return "timeout" as const;
  return { returncode: r.code, stdout: r.stdout, stderr: r.stderr };
}

function verifyReleaseAncestry(row: Obj, mergeSha: string, releaseSha: string): void {
  const r = git(["-C", repositoryPath(row), "merge-base", "--is-ancestor", mergeSha, releaseSha], 30);
  if (r === "timeout") return fail("release ancestry verification timed out");
  if (r.returncode === 1) fail("release commit does not contain the reviewed merge commit");
  if (r.returncode) {
    const detail = r.stderr.trim() || r.stdout.trim();
    fail("release ancestry could not be verified from the local repository" + (detail ? `: ${detail}` : ""));
  }
}

function ghJson(args: string[], what: string, failure: (r: { stderr: string; stdout: string }) => string): unknown {
  const r = runGh(args);
  if (r === "timeout") return fail(`${what} timed out`);
  if (r.returncode) fail(failure(r));
  try {
    return JSON.parse(r.stdout);
  } catch {
    return fail(`${what === "GitHub Actions run verification" ? "GitHub Actions run response" : "GitHub Actions run list"} was not valid JSON`);
  }
}

function githubRun(row: Obj, runId: string, attempt: number): Obj {
  if (!/^[1-9][0-9]*$/.test(runId)) fail("GitHub Actions release_id must be the numeric workflow run ID");
  const payload = ghJson(
    ["run", "view", runId, "--attempt", String(attempt), "--repo", row.repository, "--json",
      "attempt,conclusion,createdAt,databaseId,event,headSha,startedAt,status,updatedAt,url,workflowName"],
    "GitHub Actions run verification",
    (r) => {
      const detail = r.stderr.trim() || r.stdout.trim();
      return "GitHub Actions run verification failed" + (detail ? `: ${detail}` : "");
    },
  );
  if (!isObj(payload)) fail("GitHub Actions run response was invalid");
  return payload as Obj;
}

const UNPROVEN = "deploy_not_started is not proven: ";

function ghApi(args: string[], what: string): string {
  const r = runGh(["api", ...args]);
  if (r === "timeout") return fail(`${UNPROVEN}${what} lookup timed out`);
  if (r.returncode) fail(`${UNPROVEN}${what} lookup failed: ${r.stderr.trim() || r.stdout.trim()}`);
  return r.stdout;
}

function ghApiObject(path: string, what: string): Obj {
  let value: unknown;
  try {
    value = JSON.parse(ghApi([path], what));
  } catch (e) {
    if (e instanceof ReviewCtlError) throw e;
  }
  return isObj(value) ? value : fail(`${UNPROVEN}${what} response was invalid`);
}

/** Display names of the jobs that deploy to the environment. A reusable workflow or an
 * environment expression may hide a deployment, so those jobs must not have started either. */
function deployJobNames(source: string, environment: string): string[] {
  let workflow: unknown;
  try {
    workflow = Bun.YAML.parse(source);
  } catch {
    fail(UNPROVEN + "workflow definition is not valid YAML");
  }
  const jobs = isObj(workflow) && isObj(workflow.jobs) ? workflow.jobs : {};
  const names: string[] = [];
  let identified = false;
  for (const [id, job] of Object.entries(jobs)) {
    if (!isObj(job)) continue;
    const target = String((isObj(job.environment) ? job.environment.name : job.environment) ?? "");
    const deploys = target.toLowerCase() === environment.toLowerCase(); // GitHub ignores case here.
    if (!deploys && !job.uses && !target.includes("${{")) continue;
    identified ||= deploys;
    names.push(String(job.name ?? id));
  }
  if (!identified) fail(`${UNPROVEN}no job declares the ${environment} environment`);
  return names;
}

/** Throws unless GitHub shows that every deploy job of this exact attempt was skipped.
 * Cancelled or failed jobs may have run, so only `skipped` proves that nothing started. */
function verifyDeployNotStarted(repository: string, runId: string, attempt: number, commitSha: string, environment: string): void {
  const base = `repos/${repository}/actions/runs/${runId}/attempts/${attempt}`;
  const run = ghApiObject(base, "workflow run");
  if (run.head_sha !== commitSha) fail(UNPROVEN + "workflow run head SHA does not match");
  // Pull request events do not run the workflow file stored at head_sha.
  if (typeof run.event !== "string" || run.event.startsWith("pull_request"))
    fail(UNPROVEN + "the workflow definition of this event is unknown");
  const path = String(run.path).replace(/@.*$/, "");
  if (!/^\.github\/workflows\/[^/]+\.ya?ml$/.test(path)) fail(UNPROVEN + "workflow path is unknown");
  const source = ghApi([`repos/${repository}/contents/${encodeURI(path)}?ref=${commitSha}`,
    "-H", "Accept: application/vnd.github.raw+json"], "workflow definition");
  const names = deployJobNames(source, environment);
  const { jobs, total_count } = ghApiObject(`${base}/jobs?per_page=100`, "workflow jobs");
  if (!Array.isArray(jobs) || !jobs.every(isObj) || jobs.length !== total_count)
    return fail(UNPROVEN + "workflow job list is incomplete");
  for (const name of names) {
    // Matrix jobs append " (values)" and reusable workflows append " / job".
    const found = jobs.filter((j) => j.name === name || [" (", " / "].some((s) => String(j.name).startsWith(name + s)));
    if (!found.length) fail(`${UNPROVEN}job ${name} is not in the run`);
    if (found.some((j) => j.status !== "completed" || j.conclusion !== "skipped"))
      fail(`${UNPROVEN}job ${name} was not skipped`);
  }
}

const attemptUrl = (run: Obj) => String(run.url).replace(/\/attempts\/\d+$/, "") + "/attempts/" + run.attempt;
const supersededRun = (run: Obj) => run.status === "completed" && ["cancelled", "skipped"].includes(run.conclusion);

function validateRelease(r: Obj, p: Obj, row: Obj, mergeSha: string, offline: boolean, recording: boolean | "auto"): void {
  if (p.release.mode === "not_applicable") fail("a not_applicable delivery plan cannot have release receipts");
  const status = r.status;
  if (!["started", "succeeded", "failed"].includes(status)) fail("release status must be started, succeeded, or failed");
  const releaseId = nonempty(r.release_id, "release_id");
  const identifier = nonempty(r.release_identifier, "release_identifier");
  if (identifier !== p.release.identifier) fail("release identifier does not match the frozen delivery plan");
  if (nonempty(r.environment, "environment") !== p.release.environment)
    fail("release environment does not match the frozen delivery plan");
  if (!isSha(r.commit_sha)) fail("release commit_sha must be a 40-hex SHA");
  stringList(r.evidence, "release evidence");
  const releaseUrl = nonempty(r.release_url, "release_url");
  if ("deploy_not_started" in r) {
    if (r.deploy_not_started !== true) fail("deploy_not_started must be true or omitted");
    if (status !== "failed" || p.release.mode !== "github-actions")
      fail("deploy_not_started requires a failed GitHub Actions release");
  }
  if (p.release.mode === "github-actions") {
    const attempt = r.release_attempt;
    if (!isInt(attempt) || typeof attempt === "boolean" || attempt < 1)
      fail("GitHub Actions release_attempt must be a positive integer");
    if (offline) {
      if (!/^[1-9][0-9]*$/.test(releaseId)) fail("invalid workflow run ID");
      return;
    }
    const run = githubRun(row, releaseId, attempt);
    if (String(run.databaseId) !== releaseId) fail("GitHub Actions run ID does not match");
    if (run.attempt !== attempt) fail("GitHub Actions run attempt does not match");
    if (run.workflowName !== p.release.identifier)
      fail("GitHub Actions workflow does not match the frozen release identifier");
    if (run.headSha !== r.commit_sha) fail("release commit does not match the GitHub Actions run head SHA");
    if (pullRequestRun(run)) fail("a pull request run is not a release");
    if (run.url !== releaseUrl && attemptUrl(run) !== releaseUrl) fail("release URL does not match the GitHub Actions run");
    if (status === "succeeded" && (run.status !== "completed" || run.conclusion !== "success"))
      fail("GitHub Actions run is not completed successfully");
    if (recording && status === "failed" && supersededRun(run)) fail("cancelled or skipped run is not a failed release");
    if (status === "failed" && (run.status !== "completed" || run.conclusion == null || run.conclusion === "success"))
      fail("GitHub Actions run does not confirm a failed release");
    // The ledger binds the receipt digest, so the claim is proven once, when it is recorded.
    if (recording && status === "failed" && (recording === "auto" || r.deploy_not_started)) {
      try {
        verifyDeployNotStarted(row.repository, releaseId, attempt, r.commit_sha, p.release.environment);
        if (recording === "auto") r.deploy_not_started = true;
      } catch (e) {
        // A supplied claim must be proven. Automatic recording can omit the claim and still record the failure.
        if (recording !== "auto" || !(e instanceof ReviewCtlError)) throw e;
      }
    }
  }
  if (!offline && status === "succeeded") verifyReleaseAncestry(row, mergeSha, r.commit_sha);
}

/** Read-only ways to look at the released change; load and data changes have no method here. */
const DIRECT_METHODS = new Set(["http-get", "http-head", "screen", "read-command"]);

/** Direct evidence: the changed function itself was exercised read-only on the deployed target. Returns each check's health. */
function validateDirectChecks(r: Obj, p: Obj): boolean[] {
  if (r.signals !== undefined) fail("direct observation records checks, not signals");
  const checks = r.checks;
  if (!Array.isArray(checks) || !checks.length) fail("direct observation requires at least one check");
  const seen = new Set<string>();
  for (const c of checks) {
    if (!isObj(c)) fail("each direct check must be an object");
    const name = nonempty(c.name, "check name");
    if (seen.has(name)) fail("direct check names must be unique");
    seen.add(name);
    if (!DIRECT_METHODS.has(c.method)) fail("direct check method must be " + [...DIRECT_METHODS].join(", "));
    for (const field of ["target", "expected", "actual"]) nonempty(c[field], `check ${field}`);
    if (typeof c.healthy !== "boolean") fail("check healthy must be boolean");
  }
  const missing = p.monitoring.signals.filter((s: Obj) => s.source === "direct" && !seen.has(s.name)).map((s: Obj) => s.name);
  if (missing.length) fail("direct checks do not cover the frozen plan (missing: " + missing.join(", ") + ")");
  return checks.map((c: Obj) => c.healthy);
}

function validateSiemSignals(r: Obj, p: Obj): boolean[] {
  const signals = r.signals;
  if (!Array.isArray(signals)) fail("observation signals must be a list");
  const planned = new Set<string>(p.monitoring.signals.map((s: Obj) => s.name));
  const seen = new Set<string>();
  for (const s of signals) {
    if (!isObj(s)) fail("each observed signal must be an object");
    const name = nonempty(s.name, "signal name");
    if (seen.has(name)) fail("observation signal names must be unique");
    seen.add(name);
    if (s.source !== "siem") fail("observation signal source must be siem");
    if (typeof s.healthy !== "boolean") fail("signal healthy must be boolean");
    nonempty(s.evidence, "signal evidence");
  }
  const missing = [...planned].filter((n) => !seen.has(n)).sort();
  const unexpected = [...seen].filter((n) => !planned.has(n)).sort();
  if (missing.length || unexpected.length) {
    const details = [];
    if (missing.length) details.push("missing: " + missing.join(", "));
    if (unexpected.length) details.push("unexpected: " + unexpected.join(", "));
    fail("observation signals do not match the frozen plan (" + details.join("; ") + ")");
  }
  return signals.map((s: Obj) => s.healthy);
}

function validateObservation(r: Obj, p: Obj, observed: Micros, mergedAt: Micros): void {
  if (p.release.mode === "not_applicable") fail("a not_applicable delivery plan cannot have observation receipts");
  if (!["post_release", "post_recovery"].includes(r.phase)) fail("observation phase must be post_release or post_recovery");
  if (!["healthy", "degraded"].includes(r.status)) fail("observation status must be healthy or degraded");
  const started = time(r.started_at);
  const ended = time(r.ended_at);
  if (started < mergedAt) fail("observation started before the merge");
  if (ended < started) fail("observation ended_at precedes started_at");
  if (future(ended)) fail("observation ended_at is in the future");
  if (observed < ended) fail("observation observed_at precedes ended_at");
  if (r.log_source !== "siem" && r.log_source !== "direct") fail("observation log_source must be siem or direct");
  const direct = r.log_source === "direct";
  const issues = r.issues;
  if (!Array.isArray(issues) || issues.some((i) => typeof i !== "string" || !i.trim()))
    fail("observation issues must be a list of non-empty strings");
  const healthy = direct ? validateDirectChecks(r, p) : validateSiemSignals(r, p);
  const kind = direct ? "check" : "signal";
  if (r.status === "healthy") {
    if (issues.length) fail("healthy observation must not contain issues");
    if (healthy.some((h) => !h)) fail(`healthy observation contains an unhealthy ${kind}`);
    // Log analysis needs an interval to say anything; a direct check of the changed function is complete once it ran.
    if (!direct && ended - started < Math.max(30, p.monitoring.window_minutes) * MINUTE)
      fail("healthy observation window is too short");
  } else {
    if (!issues.length) fail("degraded observation must contain at least one issue");
    if (healthy.every((h) => h)) fail(`degraded observation must contain an unhealthy ${kind}`);
  }
}

function validateIncident(r: Obj): void {
  if (!["SEV1", "SEV2", "SEV3", "SEV4"].includes(r.severity)) fail("incident severity must be SEV1..SEV4");
  nonempty(r.impact, "incident impact");
  stringList(r.signals, "incident signals");
  stringList(r.containment_actions, "incident containment_actions");
  if (typeof r.suspected_release !== "boolean") fail("incident suspected_release must be boolean");
}

function validateRecovery(r: Obj, p: Obj, observed: Micros, mergedAt: Micros): void {
  if (p.recovery.preferred_strategy === "not_applicable")
    fail("a not_applicable recovery plan cannot have recovery receipts");
  if (!RECOVERY_STRATEGIES.has(r.strategy)) fail("invalid recovery strategy");
  if (!["started", "succeeded", "failed"].includes(r.status)) fail("recovery status must be started, succeeded, or failed");
  const started = time(r.started_at);
  if (started < mergedAt) fail("recovery started before the merge");
  if (future(started)) fail("recovery started_at is in the future");
  if (r.status === "started") {
    if (r.completed_at !== undefined && r.completed_at !== null) fail("started recovery must not include completed_at");
    if (observed < started) fail("recovery observed_at precedes started_at");
  } else {
    const completed = time(r.completed_at);
    if (completed < started) fail("recovery completed_at precedes started_at");
    if (future(completed)) fail("recovery completed_at is in the future");
    if (observed < completed) fail("recovery observed_at precedes completed_at");
  }
  stringList(r.actions, "recovery actions");
  stringList(r.verification, "recovery verification");
  stringList(r.evidence, "recovery evidence");
  if (r.strategy !== p.recovery.preferred_strategy) nonempty(r.deviation_reason, "recovery deviation_reason");
}

function validatePostmortem(r: Obj): void {
  nonempty(r.path_or_url, "postmortem path_or_url");
  nonempty(r.root_cause, "postmortem root_cause");
  stringList(r.actions, "postmortem actions");
}

function validateReceipt(receipt: unknown, row: Obj, p: Obj, offline = false, recording: boolean | "auto" = false): [string, Micros] {
  const [mergeSha, mergedAt] = mergeInfo(row);
  const [type, observed] = validateCommon(receipt, row.url, mergeSha, mergedAt);
  if (p.release.mode === "not_applicable") fail("a not_applicable delivery plan cannot have delivery receipts");
  const r = receipt as Obj;
  ({
    release: () => validateRelease(r, p, row, mergeSha, offline, recording),
    observation: () => validateObservation(r, p, observed, mergedAt),
    incident: () => validateIncident(r),
    recovery: () => validateRecovery(r, p, observed, mergedAt),
    postmortem: () => validatePostmortem(r),
  })[type as "release"]();
  return [type, observed];
}

function receiptSummary(r: Obj): Obj {
  const out: Obj = { type: r.type, observed_at: r.observed_at };
  for (const f of ["status", "phase", "severity", "strategy", "release_id", "release_attempt", "release_identifier"])
    if (f in r) out[f] = r[f];
  return out;
}

function loadReceipt(entry: unknown, workspace = root): Obj {
  if (!isObj(entry)) fail("delivery receipt ledger entry is invalid");
  return readBound(entry as Obj, "delivery receipt", workspace) as Obj;
}

const receiptTime = (r: Obj) => time(r.observed_at);
const ordered = (rs: Obj[]) => [...rs].sort(compareReceipts);
const latest = (rs: Obj[]): Obj | null =>
  rs.reduce<Obj | null>((m, r) => (m === null || compareReceipts(r, m) > 0 ? r : m), null);

/** Each Actions attempt has one start and one terminal result. Other evidence keeps its unique timestamp. */
function checkReceiptIdentity(receipts: Obj[], history: ReturnType<typeof plans>): void {
  const times = new Map<Micros, boolean>(), events = new Set<string>();
  for (const [i, r] of receipts.entries()) {
    const observed = receiptTime(r);
    const release = r.type === "release" && (history.byReceipt[i] ?? history.current).release.mode === "github-actions";
    if (times.has(observed) && !(release && times.get(observed))) fail("delivery receipt observed_at timestamps must be unique");
    times.set(observed, release);
    if (!release) continue;
    const key = JSON.stringify([r.release_id, r.release_attempt, r.status === "started" ? "start" : "finish"]);
    if (events.has(key)) fail("duplicate release event for this workflow run and attempt");
    events.add(key);
  }
}

function loadValidReceipts(row: Obj, history: ReturnType<typeof plans>, snapshotRoot?: string, activeMonitoring = false, extra?: Obj): Obj[] {
  const entries = (row.delivery || {}).receipts ?? [];
  if (!Array.isArray(entries)) fail("delivery receipts ledger field is invalid");
  const receipts: Obj[] = [];
  for (const [i, entry] of entries.entries()) {
    const p = history.byReceipt[i] ?? history.current;
    const receipt = loadReceipt(entry, snapshotRoot);
    if (entry.delivery_plan_sha256 !== deliveryPlanDigest(p))
      fail("delivery receipt is bound to a different delivery plan");
    const [, observed] = validateReceipt(receipt, row, p, snapshotRoot !== undefined);
    if (snapshotRoot !== undefined) {
      const recorded = time(entry.recorded_at);
      if (recorded < observed || (!activeMonitoring && recorded > time(row.delivery.completed_at))) fail("invalid recording chronology");
      for (const [field, value] of Object.entries(receiptSummary(receipt)))
        if (entry[field] !== value) fail("delivery receipt summary mismatch");
    }
    receipts.push(receipt);
  }
  checkReceiptIdentity(extra ? [...receipts, extra] : receipts, history);
  return ordered(currentEvidence(receipts, history.activeFrom));
}

// A corrected path needs its own release. Earlier failures and incidents still
// require evidence, even if they were recorded under a different workflow.
function currentEvidence(receipts: Obj[], activeFrom: number): Obj[] {
  return receipts.filter((r, i) => i >= activeFrom ||
    (r.type === "release" ? r.status === "failed" : r.type !== "observation" || r.status !== "healthy"));
}

const dueLine = (row: Obj) => ({ status: row.status, url: row.url, merge: (row.delivery || {}).merge ?? null });

export function commandDue(args: Args): void {
  if (args.auto) return commandDueAuto(args);
  for (const row of readLedger(args.ledger))
    if (POST_MERGE_DISPATCH_STATUSES.has(row.status) || (row.status === "delivery_abandoned" && row.approval?.delivery_plan)) printJson(dueLine(row));
}

type ReleaseRunCache = Map<string, Obj[] | ReviewCtlError>;

function githubReleaseRuns(repository: string, workflow: string, cache: ReleaseRunCache): Obj[] {
  const key = JSON.stringify([repository, workflow]);
  if (!cache.has(key)) {
    try {
      cache.set(key, listGithubReleaseRuns(repository, workflow));
    } catch (e) {
      if (!(e instanceof ReviewCtlError)) throw e;
      cache.set(key, e);
    }
  }
  const result = cache.get(key)!;
  if (result instanceof ReviewCtlError) throw result;
  return result;
}

function listGithubReleaseRuns(repository: string, workflow: string): Obj[] {
  const runs = ghJson(
    ["run", "list", "--repo", repository, "--workflow", workflow, "--limit", "50", "--json",
      "attempt,conclusion,createdAt,databaseId,event,headSha,startedAt,status,updatedAt,url"],
    "GitHub Actions run listing",
    (r) => "GitHub Actions run listing failed: " + r.stderr.trim(),
  );
  // Pull request runs test the head branch and never deploy, so they are not releases.
  return Array.isArray(runs) ? runs.filter(r => !pullRequestRun(r)) : [];
}

const pullRequestRun = (run: Obj) => typeof run?.event === "string" && run.event.startsWith("pull_request");

const hasCommit = (repo: string, sha: string) => {
  const r = git(["-C", repo, "cat-file", "-e", `${sha}^{commit}`], 30);
  return r !== "timeout" && r.returncode === 0;
};

// A killed fetch leaves tmp_pack_* behind; drop only the ones this attempt created.
export function removePartialPacks(repo: string, sinceMs: number): void {
  const r = git(["-C", repo, "rev-parse", "--path-format=absolute", "--git-path", "objects/pack"], 30);
  if (r === "timeout" || r.returncode) return;
  const dir = r.stdout.trim();
  for (const name of existsSync(dir) ? readdirSync(dir) : []) {
    if (!/^tmp_(pack|idx)_/.test(name)) continue;
    const path = join(dir, name);
    try {
      if (statSync(path).mtimeMs >= sinceMs - 1000) rmSync(path, { force: true });
    } catch {}
  }
}

const FETCH_TIMEOUT = "repository fetch timed out";
type FetchPause = { count: number; until: number; url: string };
const fetchPauses = (ledger: string) => join(dirname(ledger), "delivery_fetch_pauses");

// Fetch only commits that are missing locally, never all refs of a large repository.
function fetchCommits(row: Obj, shas: string[], fetched: Set<string>): void {
  const repo = repositoryPath(row);
  const missing = [...new Set(shas)].filter((sha) => !fetched.has(`${row.repository}@${sha}`) && !hasCommit(repo, sha));
  if (!missing.length) return;
  const started = Date.now();
  const r = git(["-C", repo, "fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "origin", ...missing], 300);
  if (r === "timeout") {
    removePartialPacks(repo, started);
    return fail(FETCH_TIMEOUT);
  }
  if (r.returncode) {
    removePartialPacks(repo, started);
    fail("repository fetch failed: " + r.stderr.trim());
  }
  for (const sha of missing) fetched.add(`${row.repository}@${sha}`);
}

function releaseReceipt(row: Obj, p: Obj, mergeSha: string, run: Obj, status: string, observedAt: string): Obj {
  return {
    schema_version: SCHEMA_VERSION,
    url: row.url,
    type: "release",
    observed_at: observedAt,
    merge_sha: mergeSha,
    status,
    release_id: String(run.databaseId),
    release_attempt: run.attempt,
    release_identifier: p.release.identifier,
    environment: p.release.environment,
    commit_sha: run.headSha,
    release_url: attemptUrl(run),
    evidence: [`GitHub Actions run ${run.url} (${run.conclusion || run.status})`],
  };
}

function writeRelease(row: Obj, receipt: Obj): [string, Buffer, unknown] {
  const dir = join(root, "delivery-artifacts");
  mkdirSync(dir, { recursive: true });
  const name = row.url.replace(/^https:\/\/github\.com\//, "").replaceAll("/", "--");
  const path = join(dir, `${name}--release-${receipt.status}-${receipt.release_id}-${receipt.release_attempt}-${sha256(JSON.stringify(receipt))}.json`);
  writeFileSync(path, JSON.stringify(receipt, null, 2) + "\n");
  return readArtifact(path, "delivery receipt");
}

const CANCELLATION_GRACE_MS = 10 * 60_000;

function autoRelease(ledger: string, row: Obj, history: ReturnType<typeof plans>, fetched: Set<string>, runCache: ReleaseRunCache): string | null {
  const p = history.current;
  const [mergeSha, mergedAt] = mergeInfo(row);
  const entries: Obj[] = row.delivery.receipts ?? [];
  const previous = latest(entries.slice(history.activeFrom).filter(e => e.type === "release"));
  const prior = previous?.status === "started" ? previous : null;
  const listed = githubReleaseRuns(row.repository, p.release.identifier, runCache);
  const matches = (r: Obj) => !!prior && String(r.databaseId) === prior.release_id && r.attempt === prior.release_attempt;
  const start = (r: Obj) => r.startedAt || r.createdAt;
  const event = (r: Obj, status: "started" | "succeeded") => ({
    type: "release", status, observed_at: status === "started" ? start(r) : r.updatedAt,
    release_id: String(r.databaseId), release_attempt: r.attempt,
  });
  // A newer run can already be queued or running when its predecessor fails.
  // It must finish later and contain the merge, even if its start predates the failure.
  const successor = (r: Obj) => {
    if (!previous) return true;
    if (previous.status !== "failed") return compareReceipts(event(r, "started"), previous) > 0;
    if (r.status !== "completed" || r.conclusion !== "success") return false;
    const finish = event(r, "succeeded");
    return compareReleaseRuns(finish, previous) > 0 && time(start(r)) <= time(r.updatedAt) &&
      compareReceipts(finish, previous) > 0;
  };
  // A plan corrected back to an earlier path lists runs whose result is already on record.
  const recorded = (r: Obj) => entries.some(e => e.type === "release" && e.status !== "started" &&
    e.release_id === String(r.databaseId) && e.release_attempt === r.attempt);
  let runs = listed.filter(r => time(r.createdAt) >= mergedAt && !recorded(r) && successor(r));
  if (prior) {
    const pinned = listed.find(matches) ?? githubRun(row, prior.release_id, prior.release_attempt);
    if (!matches(pinned)) fail("cannot verify the previously started release attempt");
    // The pinned run may already have fallen out of the latest 50.
    if (!supersededRun(pinned)) runs = [pinned];
    else runs.push({ ...pinned, createdAt: pinned.createdAt ?? prior.observed_at });
  }
  runs.sort((a, b) => previous?.status === "failed"
    ? compareReceipts(event(b, "succeeded"), event(a, "succeeded"))
    : compareReceipts(event(a, "started"), event(b, "started")));
  let cancelled: Obj | undefined;
  for (const run of runs) {
    fetchCommits(row, [mergeSha, String(run.headSha)], fetched);
    try {
      verifyReleaseAncestry(row, mergeSha, run.headSha);
    } catch (e) {
      if (e instanceof ReviewCtlError && e.message.includes("does not contain")) continue;
      throw e;
    }
    if (supersededRun(run)) {
      cancelled = run;
      continue;
    }
    if (cancelled && time(start(run)) < time(start(cancelled))) continue;
    if (run.status === "queued" && !run.startedAt) return null;
    // A previous pass may have persisted the overlapping start before
    // verification of the finish failed. The failure is still the latest event.
    if (!entries.some(e => e.type === "release" && e.status === "started" && e.release_id === String(run.databaseId) && e.release_attempt === run.attempt))
      recordReceipt(ledger, row.url, releaseReceipt(row, p, mergeSha, run, "started", start(run)));
    if (run.status !== "completed") return null;
    const final = run.conclusion === "success" ? "succeeded" : "failed";
    const receipt = releaseReceipt(row, p, mergeSha, run, final, run.updatedAt);
    recordReceipt(ledger, row.url, receipt);
    return final === "failed" ? "release failed" : null;
  }
  if (cancelled && Date.now() >= Date.parse(cancelled.updatedAt) + CANCELLATION_GRACE_MS)
    return "no successor after " + cancelled.conclusion + " run " + cancelled.databaseId + "/" + cancelled.attempt;
  return null;
}

/** A SIEM interval starts at the actual success, even when reconciled much later.
 * A plan naming direct checks can be verified immediately. */
export function monitoringEnd(row: Obj, p: Obj): number | null {
  if (!["post_release_monitoring", "recovered_monitoring"].includes(row.status) ||
      Array.isArray(p?.monitoring?.signals) && p.monitoring.signals.every((s: Obj) => s?.source === "direct")) return null;
  const successes = (row.delivery?.receipts ?? []).filter((e: Obj) =>
    ["release", "recovery"].includes(e.type) && e.status === "succeeded");
  const at = Math.max(...successes.map((e: Obj) => Date.parse(e.observed_at)).filter(Number.isFinite));
  return Number.isFinite(at) ? at + Math.max(30, p?.monitoring?.window_minutes ?? 30) * 60_000 : null;
}

const READER_HOLD = "read access required for monitoring: ";

// Only a missing observation may be held. A successful successor after a failure
// still needs incident and recovery evidence, even in post_release_monitoring,
// unless the failure is proven not to have reached production.
export function observationHold(row: Obj, workspace = root): string | null {
  if (!["post_release_monitoring", "recovered_monitoring"].includes(row.status)) return null;
  try {
    const history = plans(row, workspace), p = history.current;
    const readers = localConfig(join(workspace, "config/config.toml")).delivery_observation_readers?.[row.repository];
    const missing = new Set<string>();
    for (const { source } of p.monitoring.signals) {
      const reader = readers?.[source];
      if (source !== "direct" && source !== "github-actions" && !(typeof reader === "string" && reader.trim())) missing.add(source);
    }
    if (!missing.size) return null;
    const receipts = loadValidReceipts(row, history, workspace, true);
    const [gaps] = completionGaps(receipts, p);
    return gaps.length === 1 && OBSERVATION_GAPS.has(gaps[0]!) ? READER_HOLD + [...missing].sort().join(", ") : null;
  } catch (e) {
    // A broken binding is itself actionable, not proof of a missing reader.
    if (e instanceof ReviewCtlError) return null;
    throw e;
  }
}

// A successor can have a new monitoring window while the failed delivery
// was already waiting for an investigator at rollout. Old rows may say false.
export function recoveryBacklog(row: Obj, installed: number): boolean {
  const d = row.delivery;
  return !!d?.recovery_candidate && (!!d.abandoned || !!d.receipts?.some((e: Obj) =>
    e.type === "release" && e.status === "failed" && Date.parse(e.recorded_at ?? e.observed_at) <= installed));
}

const waiting = (status: string) => ["merged_waiting_release", "release_in_progress"].includes(status);

function commandDueAuto(args: Args): void {
  const fetched = new Set<string>();
  const runCache: ReleaseRunCache = new Map();
  const pauses = store.map<FetchPause>(fetchPauses(args.ledger));
  const timedOut = new Set<string>();
  // Revisit historical abandonments incrementally, without migrating the ledger.
  const rollout = join(dirname(args.ledger), "delivery_rollout");
  const saved = store.doc<number | null>(rollout, null);
  const installed = saved ?? Date.now();
  if (saved === null) store.setDoc(rollout, installed);
  let historical = 0, backlog = 0;
  for (const row of readLedger(args.ledger)) {
    const legacy = row.status === "delivery_abandoned";
    if (!legacy && !POST_MERGE_DISPATCH_STATUSES.has(row.status)) continue;
    if (!isObj(row.approval?.delivery_plan)) {
      if (!legacy) abandon(args.ledger, row, "merged without an approved delivery plan");
      continue;
    }
    const previous = row.delivery?.investigation;
    const historicalRecovery = recoveryBacklog(row, installed);
    if (Date.parse(row.delivery?.next_check_at) > Date.now()) {
      if (row.last_error === FETCH_TIMEOUT) continue;
      if (!(historicalRecovery && !row.delivery?.backlog) && !previous?.startsWith("no successor") &&
          (!previous || observationHold(row) === (previous.startsWith(READER_HOLD) ? previous : null))) continue;
    }
    // A release with no Git ancestry check (e.g. docs only) can still finish.
    const pause = pauses[row.repository];
    if (row.approval.delivery_plan.release?.mode === "github-actions" &&
        (timedOut.has(row.repository) || (pause && pause.until > Date.now()))) continue;
    if (legacy && historical++ >= 2) continue;
    const beforePlan = row.approval.delivery_plan;
    const beforeEnd = monitoringEnd(row, beforePlan);
    const old = legacy || row.delivery?.abandoned || row.delivery?.backlog || historicalRecovery ||
      (beforeEnd !== null ? beforeEnd <= installed :
        (waiting(row.status) && beforePlan.release?.mode !== "external" ? !!timeoutReason(row, installed) :
        Date.parse(row.delivery?.receipts?.at(-1)?.observed_at ?? row.delivery?.merge?.merged_at) <= installed));
    if (old && !legacy && !waiting(row.status) && !row.delivery?.next_check_at && backlog++ >= 2) continue;
    let reason: string | null = null;
    let missing: string | undefined;
    let workflow: string | undefined;
    let current = row;
    try {
      const history = plans(row), p = history.current;
      workflow = p.release.identifier;
      const entries = currentEvidence(row.delivery?.receipts ?? [], history.activeFrom);
      const state = legacy ? deriveDeliveryStatus(entries) : row.status;
      // Summaries omit observation start times and recovery completion times.
      // Read the bound files first and pay for online verification only when all gates could pass.
      if (p.release.mode === "not_applicable" || (entries.some(e => e.type === "observation" && e.status === "healthy") &&
          !completionGaps(entries.map(e => loadReceipt(e)), p)[0].length)) {
        commandComplete({ ledger: args.ledger, url: row.url } as Args);
        continue;
      }
      const release = latest(entries.filter(e => e.type === "release"));
      if (p.release.mode === "github-actions" && (waiting(state) || release?.status === "failed"))
        reason = autoRelease(args.ledger, row, history, fetched, runCache);
      current = findRow(readLedger(args.ledger), row.url);
      if (current.status === "completed") continue;
      if (current.status === "recovering" && release?.status !== "failed" && reason === "release failed") {
        // Check for a successor before handing this failure to an investigator.
        reason = autoRelease(args.ledger, current, history, fetched, runCache);
        current = findRow(readLedger(args.ledger), row.url);
      }
      if (legacy && current.status === "delivery_abandoned" && entries.length) {
        // Verify historical evidence against the frozen plan before restoring its phase.
        const receipts = loadValidReceipts(current, plans(current));
        if (!updateDelivery(args.ledger, current, r => { r.status = deriveDeliveryStatus(receipts); })) continue;
        current = findRow(readLedger(args.ledger), row.url);
      }
      if (pause && (pause.url === row.url || [...fetched].some((k) => k.startsWith(row.repository + "@")))) {
        delete pauses[row.repository];
        store.updateMap(fetchPauses(args.ledger), (m) => { delete m[row.repository]; return m; });
      }
      const end = monitoringEnd(current, p);
      if (end !== null && Date.now() < end) {
        updateDelivery(args.ledger, current, r => {
          if (r.last_error === FETCH_TIMEOUT) r.last_error = null;
          delete r.delivery.investigation;
          r.delivery.backlog = !!old;
          r.delivery.next_check_at = new Date(end).toISOString();
        });
        continue;
      }
      // External release evidence has no automatic provider. Hand it off at merge.
      reason ??= observationHold(current) ?? timeoutReason(current);
      if (!waiting(current.status) || p.release.mode === "external") reason ??= current.status;
    } catch (e) {
      if (!(e instanceof ReviewCtlError)) throw e;
      current = findRow(readLedger(args.ledger), row.url);
      if (current.status === "completed") continue;
      missing = /could not find any workflows named/.test(e.message) ? workflow : undefined;
      reason = missing ? MISSING_WORKFLOW + " (verify the release path and replan)" : e.message;
      if (blockerUnchanged(args.ledger, current.url, reason) === false)
        printJson({ status: current.status, url: current.url, blocker: reason });
      current = findRow(readLedger(args.ledger), row.url);
      // Shared outages are retried by the next pass, without a worker per PR.
      if (reason === FETCH_TIMEOUT) {
        timedOut.add(row.repository);
        const next = { count: (pause?.count ?? 0) + 1, until: Date.now() + 10 * 60_000, url: row.url };
        store.updateMap<FetchPause>(fetchPauses(args.ledger), (m) => ({ ...m, [row.repository]: next }));
        updateDelivery(args.ledger, current, r => {
          const delivery = (r.delivery ??= {});
          delivery.next_check_at = new Date(next.until).toISOString();
          if (next.count >= 3 && !delivery.investigation) delivery.investigation = FETCH_TIMEOUT;
          if (historicalRecovery) delivery.backlog = true;
        });
        continue;
      }
      if (UNAVAILABLE_RE.test(reason)) {
        if (legacy || !waiting(current.status)) updateDelivery(args.ledger, current, r => { (r.delivery ??= {}).next_check_at = new Date(Date.now() + 10 * 60_000).toISOString(); });
        continue;
      }
    }
    const d = current.delivery ?? {};
    if (reason && d.investigation === reason && reason.startsWith("no successor") && current.last_error !== FETCH_TIMEOUT) continue;
    if (!reason && !d.investigation && !d.missing_workflow && !d.next_check_at && !legacy) continue;
    if (updateDelivery(args.ledger, current, r => {
      if (!missing && (r.last_error === r.delivery?.investigation || r.last_error === FETCH_TIMEOUT)) r.last_error = null;
      const delivery = (r.delivery ??= {});
      if (missing) {
        delivery.missing_workflow = missing;
        if (r.status === "delivery_abandoned") r.status = "merged_waiting_release";
      } else delete delivery.missing_workflow;
      if (reason) {
        delivery.investigation = reason;
        delivery.backlog = !!old;
        delivery.next_check_at = new Date(Date.now() + (waiting(r.status) ? 10 * 60_000 : 6 * 3600_000)).toISOString();
      } else {
        delete delivery.investigation;
        delete delivery.next_check_at;
      }
    }) && reason && !missing) printJson(dueLine(current));
  }
}

const MISSING_WORKFLOW = "release workflow named in the delivery plan does not exist";

// A receipt, correction or completion may have landed during a GitHub lookup.
function updateDelivery(ledger: string, before: Obj, change: (row: Obj) => void): boolean {
  return withLedgerLock(ledger, () => {
    const rows = readLedger(ledger);
    const row = findRow(rows, before.url);
    if (row.status !== before.status || stableStringify(row.delivery) !== stableStringify(before.delivery) ||
        row.approval?.delivery_plan_sha256 !== before.approval?.delivery_plan_sha256) return false;
    change(row);
    writeLedger(ledger, rows);
    return true;
  });
}

function abandon(ledger: string, before: Obj, reason: string): void {
  if (updateDelivery(ledger, before, (row) => {
    row.status = "delivery_abandoned";
    row.last_error = reason;
    (row.delivery ??= {}).abandoned = { reason, at: timestamp() };
  })) printJson({ action: "abandoned", url: before.url, reason });
}

function blockerUnchanged(ledger: string, url: string, message: string): boolean {
  return withLedgerLock(ledger, () => {
    const rows = readLedger(ledger);
    const row = findRow(rows, url);
    if (row.last_error === message) return true;
    row.last_error = message;
    writeLedger(ledger, rows);
    return false;
  });
}

function readArtifact(raw: string, kind: string): [string, Buffer, unknown] {
  const [path, rel] = resolveArtifactPath(raw, root);
  try {
    const payload = readFileSync(path);
    return [rel, payload, JSON.parse(payload.toString("utf8"))];
  } catch (e) {
    return fail(`cannot read ${kind}: ${(e as Error).message}`);
  }
}

export function commandReplan(args: Args): void {
  const [rel, payload, correction] = readArtifact(args.correction, "delivery plan correction");
  const url = withLedgerLock(args.ledger, () => {
    const rows = readLedger(args.ledger);
    const row = findRow(rows, args.url);
    const history = plans(row), previous = history.current;
    mergeInfo(row);
    const digest = sha256(payload);
    const delivery = (row.delivery ??= {});
    const existing = delivery.plan_correction;
    if (existing?.sha256 === digest) {
      printJson({ action: "already_replanned", url: row.url });
      return null;
    }
    if (!POST_MERGE_DISPATCH_STATUSES.has(row.status)) fail("delivery plan correction requires an active merged delivery");
    const receipts = loadValidReceipts(row, history, root, true);
    const effective = validatePlanCorrection(correction, row, previous);
    if (delivery.missing_workflow && effective.release.mode === "github-actions" &&
        effective.release.identifier === delivery.missing_workflow)
      fail("delivery plan correction must replace the missing workflow");
    delete delivery.investigation;
    delete delivery.next_check_at;
    delete delivery.missing_workflow;
    if (existing) (delivery.prior_plan_corrections ??= []).push(existing);
    if (effective.release.mode !== previous.release.mode || effective.release.identifier !== previous.release.identifier) {
      delete delivery.recovery_candidate;
      row.status = deriveDeliveryStatus(currentEvidence(receipts, receipts.length));
    }
    delivery.plan_correction = {
      receipt_count: delivery.receipts?.length ?? 0,
      path: rel,
      sha256: digest,
      recorded_at: timestamp(),
      reason_code: (correction as Obj).reason_code,
      previous_delivery_plan_sha256: deliveryPlanDigest(previous),
      effective_delivery_plan_sha256: deliveryPlanDigest(effective),
    };
    row.last_error = null;
    writeLedger(args.ledger, rows);
    return row.url;
  });
  if (url) printJson({ action: "replanned", url });
}

export function commandRecord(args: Args): void {
  recordReceipt(args.ledger, args.url, args.receipt);
}

// A file is an external claim. Only the in-memory receipt created by autoRelease can acquire optional evidence.
function recordReceipt(ledger: string, url: string, source: string | Obj): void {
  const supplied = typeof source === "string" ? readArtifact(source, "delivery receipt") : null;
  const receipt = (supplied ? supplied[2] : source) as Obj;
  const done = withLedgerLock(ledger, () => {
    const rows = readLedger(ledger);
    const row = findRow(rows, url);
    const history = plans(row), p = history.current;
    const delivery = (row.delivery ??= {});
    const entries: Obj[] = (delivery.receipts ??= []);
    const suppliedDigest = supplied && sha256(supplied[1]);
    const index = suppliedDigest ? entries.findIndex(e => e.sha256 === suppliedDigest) : -1;
    const [type] = validateReceipt(receipt, row, history.byReceipt[index] ?? p, false, supplied ? true : "auto");
    const [rel, payload, saved] = supplied ?? writeRelease(row, receipt);
    if (!supplied && stableStringify(saved) !== stableStringify(receipt)) fail("generated release receipt changed");
    const digest = suppliedDigest ?? sha256(payload);
    if (entries.some((e) => e.sha256 === digest)) {
      loadValidReceipts(row, history);
      printJson({ action: "already_recorded", url: row.url });
      return null;
    }
    if (row.status === "completed") fail("cannot add a receipt to a completed delivery");
    const existing = loadValidReceipts(row, history, undefined, false, receipt);
    if (type === "release" && receipt.status === "succeeded" &&
        existing.some(r => r.type === "release" && r.status === "failed" && compareReceipts(r, receipt) < 0))
      delivery.recovery_candidate = { ...receiptSummary(receipt), sha256: digest };
    entries.push({
      path: rel,
      sha256: digest,
      recorded_at: timestamp(),
      delivery_plan_sha256: deliveryPlanDigest(p),
      ...receiptSummary(receipt),
    });
    row.status = deriveDeliveryStatus([...existing, receipt]);
    delete delivery.investigation;
    delete delivery.next_check_at;
    delete delivery.missing_workflow;
    delete delivery.completed_at;
    delete delivery.completion_sha256;
    delete delivery.completion_sequence;
    row.last_error = null;
    writeLedger(ledger, rows);
    return { type, url: row.url };
  });
  if (done) printJson({ action: "recorded", receipt_type: done.type, url: done.url });
}

const RELEASE_OBSERVATION = "latest post-release observation is not healthy";
const RECOVERY_OBSERVATION = "latest post-recovery observation is not healthy";
const OBSERVATION_GAPS = new Set([RELEASE_OBSERVATION, RECOVERY_OBSERVATION]);

export function completionGaps(receipts: Obj[], p: Obj): [string[], Obj[]] {
  const gaps: string[] = [];
  if (p.release.mode === "not_applicable") {
    if (receipts.length) gaps.push("not_applicable delivery plan has delivery receipts");
    return [gaps, []];
  }
  const latestRelease = latest(receipts.filter((r) => r.type === "release"));
  if (latestRelease === null) return [["successful release"], []];
  if (latestRelease.status !== "succeeded") gaps.push("latest release receipt is not succeeded");
  const releaseAt = receiptTime(latestRelease);
  const starts = receipts.filter(
    (r) =>
      r.type === "release" &&
      r.status === "started" &&
      compareReceipts(r, latestRelease) < 0 &&
      ["release_id", "release_attempt", "release_identifier", "environment", "commit_sha"].every(
        (f) => r[f] === latestRelease[f],
      ),
  );
  if (!starts.length) gaps.push("matching release started receipt");
  const adverse = adverseReceipts(receipts);
  const observations = receipts.filter((r) => r.type === "observation");

  if (!adverse.length) {
    const after = observations.filter((r) => receiptTime(r) >= releaseAt);
    const obs = latest(after);
    if (obs === null || obs.status !== "healthy" || obs.phase !== "post_release")
      gaps.push(RELEASE_OBSERVATION);
    else if (time(obs.started_at) < releaseAt) gaps.push("post-release observation started before release success");
    return [gaps, [latestRelease, ...after.slice(-1)]];
  }

  const latestAdverse = latest(adverse)!;
  const incidents = receipts.filter((r) => r.type === "incident");
  if (!incidents.length) gaps.push("incident impact and containment receipt");
  const recovery = latest(
    receipts.filter((r) => r.type === "recovery" && receiptTime(r) > receiptTime(latestAdverse)),
  );
  if (recovery === null || recovery.status !== "succeeded") {
    gaps.push("latest recovery after the latest adverse event is not succeeded");
    return [gaps, [latestRelease, latestAdverse]];
  }
  const floor = Math.max(releaseAt, time(recovery.completed_at));
  const obs = latest(observations.filter((r) => receiptTime(r) >= floor));
  if (obs === null || obs.status !== "healthy" || obs.phase !== "post_recovery")
    gaps.push(RECOVERY_OBSERVATION);
  else if (time(obs.started_at) < floor)
    gaps.push("post-recovery observation started before final recovery and release");
  if (incidents.length) {
    const pmFloor = Math.max(receiptTime(latest(incidents)!), receiptTime(recovery));
    if (!receipts.some((r) => r.type === "postmortem" && receiptTime(r) > pmFloor))
      gaps.push("postmortem after the latest incident and recovery");
  }
  const sequence = [latestRelease, latestAdverse, recovery];
  if (obs) sequence.push(obs);
  const postmortem = latest(receipts.filter((receipt) => receipt.type === "postmortem"));
  const incident = latest(incidents);
  if (incident) sequence.push(incident);
  if (postmortem) sequence.push(postmortem);
  return [gaps, [...new Set(sequence)].sort(compareReceipts)];
}

function completionPayload(row: Obj, p: Obj, sequence: Obj[]) {
  const entries: Obj[] = (row.delivery || {}).receipts ?? [];
  return {
    delivery_plan_sha256: deliveryPlanDigest(p),
    merge_sha: mergeInfo(row)[0],
    receipt_sha256: entries.map((e) => e.sha256),
    sequence: sequence.map((r) => ({ type: r.type, observed_at: r.observed_at, status: r.status ?? null })),
  };
}

export function verifyLocalRecovery(row: Obj, workspace: string, cutoff: Micros): boolean {
  const history = plans(row, workspace), frozen = history.current;
  const receipts = loadValidReceipts(row, history, workspace);
  const [gaps, sequence] = completionGaps(receipts, frozen);
  const completed = time(row.delivery.completed_at);
  const payload = completionPayload(row, frozen, sequence);
  const recovery = sequence.find((item) => item.type === "recovery");
  const adverse = latest(adverseReceipts(receipts));
  return row.status === "completed" && !gaps.length && !!recovery && !!adverse &&
    time(recovery.started_at) >= receiptTime(adverse) && completed <= cutoff &&
    receipts.every((item) => receiptTime(item) <= completed) &&
    stableStringify(payload.sequence) === stableStringify(row.delivery.completion_sequence) &&
    sha256(stableStringify(payload)) === row.delivery.completion_sha256;
}

export function commandComplete(args: Args): void {
  const url = withLedgerLock(args.ledger, () => {
    const rows = readLedger(args.ledger);
    const row = findRow(rows, args.url);
    const history = plans(row), p = history.current;
    mergeInfo(row);
    let receipts: Obj[];
    if (p.release.mode === "not_applicable") {
      receipts = [];
      if (((row.delivery || {}).receipts ?? []).length) fail("not_applicable delivery cannot contain receipts");
    } else receipts = loadValidReceipts(row, history);
    const [gaps, sequence] = completionGaps(receipts, p);
    if (gaps.length) {
      row.status = deriveDeliveryStatus(receipts);
      writeLedger(args.ledger, rows);
      printJson({ action: "incomplete", missing: gaps, url: row.url });
      throw new ExitCode(2);
    }
    const payload = completionPayload(row, p, sequence);
    const digest = sha256(stableStringify(payload));
    const delivery = (row.delivery ??= {});
    if (row.status === "completed" && delivery.completion_sha256 === digest) {
      printJson({ action: "already_completed", url: row.url });
      return null;
    }
    row.status = "completed";
    delete delivery.investigation;
    delete delivery.next_check_at;
    delivery.completed_at = timestamp();
    delivery.completion_sha256 = digest;
    delivery.completion_sequence = payload.sequence;
    row.last_error = null;
    writeLedger(args.ledger, rows);
    return row.url;
  });
  if (url) printJson({ action: "completed", url });
}

function latestAdverseEntry(row: Obj, history: ReturnType<typeof plans>): [Obj | null, Obj | null] {
  const adverse = latest(adverseReceipts(loadValidReceipts(row, history)));
  if (!adverse) return [null, null];
  const entry = row.delivery.receipts.find((e: Obj) => compareReceipts(e, adverse) === 0);
  return [entry, adverse];
}

const requireWorkspace = (args: Args, message: string) => {
  if (args.execute && resolveReal(args.ledger) !== resolveReal(defaultLedger)) fail(message);
};

const PRODUCTION_ACTION = "production-action";

// The same incident can span several PRs. The request stays local to the ledger.
// A later release or recovery changes its identity without deleting dispatch history.
const cancelledRun = /^no successor after (cancelled|skipped) run (\d+)\/(\d+)$/;
const releaseSucceeded = (receipts: Obj[]) =>
  receipts.some(r => (r.type === "release" || r.type === "recovery") && r.status === "succeeded");
const pendingRelease = (receipts: Obj[]) => !releaseSucceeded(receipts) && waiting(deriveDeliveryStatus(receipts));

function productionContext(row: Obj, receipts: Obj[], mode: string) {
  const release = latest(receipts.filter(r => r.type === "release"));
  const restored = latest(receipts.filter(r => r.type === "recovery" && r.status === "succeeded"));
  if (waiting(row.status)) {
    if (!pendingRelease(receipts)) return null;
    const cancelled = mode === "github-actions" && cancelledRun.exec(row.delivery?.investigation);
    const plan_sha256 = row.delivery?.plan_correction?.effective_delivery_plan_sha256 ?? row.approval?.delivery_plan_sha256;
    if (cancelled) return { release_id: cancelled[2], attempt: Number(cancelled[3]), event: cancelled[0], recovered_at: null,
      release_mode: mode, plan_sha256 };
    // Without an attempt, bind the request to this merge and the effective plan.
    // The job verifies the need for an operation before recording the handoff.
    const event = mode === "external" ? "外部リリースの実施・成功記録待ち" : timeoutReason(row);
    if (!event) return null;
    return { release_id: release?.release_id, attempt: release?.release_attempt, event, recovered_at: null,
      release_mode: mode, plan_sha256 };
  }
  const adverse = latest(adverseReceipts(receipts));
  if (row.status !== "recovering" || !adverse ||
      (restored && receiptTime(restored) > receiptTime(adverse)) ||
      (release && compareReceipts(release, adverse) > 0)) return null;
  return {
    release_id: release?.release_id, attempt: release?.release_attempt,
    event: receiptSummary(adverse), recovered_at: restored?.observed_at ?? null,
  };
}

export function productionDispatch(row: Obj, workspace = root) {
  const history = plans(row, workspace), p = history.current;
  const [merge] = mergeInfo(row);
  const receipts = loadValidReceipts(row, history, workspace, true);
  const context = productionContext(row, receipts, p.release.mode);
  if (!context || p.release.mode === "not_applicable" ||
      (!waiting(row.status) && deriveDeliveryStatus(receipts) !== "recovering"))
    return fail("no current production action");
  const key = sha256(stableStringify([row.repository.toLowerCase(), p.release.identifier, p.release.environment,
    context.release_id ?? merge, context.attempt ?? null]));
  const release = latest(receipts.filter(r => r.type === "release"));
  const detail = {
    ...context, merge, environment: p.release.environment, workflow: p.release.identifier,
    release_commit: waiting(row.status) ? undefined : release?.commit_sha,
    latest: receipts.length ? receiptSummary(receipts.at(-1)!) : undefined,
    recovery: {
      preferred_strategy: p.recovery.preferred_strategy, procedure: p.recovery.procedure,
      verification: p.recovery.verification, human_boundaries: p.recovery.human_boundaries ?? [],
    },
  };
  return { reason_code: PRODUCTION_ACTION, channel: "ledger", group: key, detail,
    dispatch_sha256: sha256(stableStringify([PRODUCTION_ACTION, key, row.url, detail])) };
}

export interface ProductionAction {
  kind: "production_action";
  reason: "本番の操作が要る";
  members: string[];
  details: { url: string; detail: ReturnType<typeof productionDispatch>["detail"] }[];
}

/** Dashboard and doctor share this projection. Old rows have no local dispatch. */
export function productionActions(rows: Obj[]): ProductionAction[] {
  const groups = new Map<string, ProductionAction>();
  for (const row of rows) {
    const d = row.delivery;
    const record = d?.dispatches?.findLast((e: Obj) => e.reason_code === PRODUCTION_ACTION && e.channel === "ledger" && e.delivered);
    if (!record) continue;
    const digest = d.plan_correction?.effective_delivery_plan_sha256 ?? row.approval?.delivery_plan_sha256;
    if (record.detail.plan_sha256 && record.detail.plan_sha256 !== digest) continue;
    // A newly started release is not proof of success. Keep the original reason
    // and procedure visible while the dashboard shows the new receipt separately.
    // Older cancellation dispatches predate the plan digest and release mode.
    const cancellation = typeof record.detail.event === "string" && cancelledRun.test(record.detail.event);
    if (cancellation && !record.detail.plan_sha256 && d.plan_correction &&
        (!d.plan_correction.recorded_at || !record.delivered_at || time(d.plan_correction.recorded_at) >= time(record.delivered_at))) continue;
    const context = cancellation
      ? (releaseSucceeded(d.receipts ?? []) ? null : record.detail)
      : record.detail.release_mode
      ? (waiting(row.status) && pendingRelease(d.receipts ?? []) ? record.detail : null)
      : productionContext(row, d.receipts ?? [], "github-actions");
    if (!context || context.release_id !== record.detail.release_id || context.attempt !== record.detail.attempt ||
        context.recovered_at !== record.detail.recovered_at || d.merge?.commit_sha !== record.detail.merge) continue;
    const group = groups.get(record.group) ?? { kind: "production_action", reason: "本番の操作が要る", members: [], details: [] };
    group.members.push(row.url);
    const newest = latest(d.receipts ?? []);
    group.details.push({ url: row.url, detail: { ...record.detail, ...context,
      latest: newest ? receiptSummary(newest) : record.detail.latest } });
    groups.set(record.group, group);
  }
  return [...groups.values()];
}

function dispatchProduction(args: Args): void {
  if (args.reviewer || args.detail) fail("production actions use the approved procedure and no GitHub reviewer");
  const before = findRow(readLedger(args.ledger), args.url);
  const record = productionDispatch(before);
  if (!args.execute) return printJson({ action: "production_action", execute: false, ...record });
  if (before.delivery.dispatches?.some((d: Obj) => d.dispatch_sha256 === record.dispatch_sha256 && d.delivered))
    return printJson({ action: "already_dispatched", url: args.url });
  if (!updateDelivery(args.ledger, before, row => {
    (row.delivery.dispatches ??= []).push({ ...record, delivered: true, delivered_at: timestamp() });
  })) fail("delivery changed before dispatch");
  printJson({ action: "production_action", url: args.url, dispatch_sha256: record.dispatch_sha256 });
}

export function commandReconcileDispatch(args: Args): void {
  if (!/^[0-9a-f]{64}$/.test(args.dispatch_sha256)) fail("dispatch_sha256 must be a 64-hex SHA-256");
  const evidence = nonempty(args.evidence, "reconciliation evidence");
  if (Buffer.byteLength(evidence) > 8192) fail("reconciliation evidence is too large");
  requireWorkspace(args, "executed dispatch reconciliation requires the workspace ledger");
  const url = withLedgerLock(args.ledger, () => {
    const rows = readLedger(args.ledger);
    const row = findRow(rows, args.url);
    const dispatches = (row.delivery || {}).dispatches ?? [];
    if (!Array.isArray(dispatches)) fail("post-merge dispatch ledger field is invalid");
    const matches = dispatches.filter(
      (d: Obj) => d.dispatch_sha256 === args.dispatch_sha256 && d.write_outcome === "unknown" && !d.delivered,
    );
    if (matches.length !== 1) fail("no unique unknown post-merge dispatch is available to reconcile");
    if (!args.execute) {
      printJson({ action: "dispatch_reconcile_not_written", execute: false, url: row.url });
      return null;
    }
    const record = matches[0];
    record.write_outcome = "reconciled-not-written";
    record.reconciled_at = timestamp();
    record.reconciliation = { outcome: "not-written", evidence };
    row.last_error = null;
    writeLedger(args.ledger, rows);
    return row.url;
  });
  if (url) printJson({ action: "dispatch_reconciled_not_written", url });
}

export function commandDispatch(args: Args): void {
  requireWorkspace(args, "executed post-merge dispatch requires the workspace ledger");
  if (args.reason_code === PRODUCTION_ACTION) return dispatchProduction(args);
  if (!args.reviewer || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(args.reviewer)) fail("invalid GitHub reviewer login");
  if (!RECOVERY_HUMAN_REASON_CODES.has(args.reason_code)) fail("invalid post-merge human reason code");
  const detail = nonempty(args.detail, "dispatch detail");
  if (Buffer.byteLength(detail) > 8192) fail("dispatch detail is too large");

  const url = withLedgerLock(args.ledger, () => {
    const rows = readLedger(args.ledger);
    const row = findRow(rows, args.url);
    const history = plans(row), p = history.current;
    const [mergeSha] = mergeInfo(row);
    if (!p.recovery.human_boundaries.includes(args.reason_code))
      fail("reason code is not declared in the frozen recovery plan");
    const [adverseEntry, adverseReceipt] = latestAdverseEntry(row, history);
    if (args.reason_code === "human-only-production-authentication") {
      if (!POST_MERGE_DISPATCH_STATUSES.has(row.status)) fail("production-authentication dispatch is not due");
    } else {
      if (row.status !== "recovering" || adverseReceipt === null)
        fail("recovery dispatch requires a current adverse event");
      if (!loadValidReceipts(row, history).some((r) => r.type === "incident"))
        fail("record impact and containment before human dispatch");
    }
    const anchor = adverseEntry ? adverseEntry.sha256 : mergeSha;
    const key = sha256(
      stableStringify(
        { anchor, detail, reason_code: args.reason_code, reviewer: args.reviewer, url: row.url }),
    );
    const delivery = (row.delivery ??= {});
    const dispatches: Obj[] = (delivery.dispatches ??= []);
    const previous = dispatches.find((d) => d.dispatch_sha256 === key);
    if (previous?.delivered) {
      printJson({ action: "already_dispatched", url: row.url });
      return null;
    }
    if (previous?.write_outcome === "unknown")
      fail("post-merge dispatch outcome is unknown; reconcile before retrying");
    if (!args.execute) {
      printJson({
        action: "post_merge_human_required",
        execute: false,
        reason_code: args.reason_code,
        reviewer: args.reviewer,
        url: row.url,
      });
      return null;
    }
    const record: Obj = previous ?? {
      dispatch_sha256: key,
      anchor_sha256: anchor,
      reason_code: args.reason_code,
      reviewer: args.reviewer,
      detail,
      delivered: false,
    };
    if (!previous) dispatches.push(record);
    record.attempted_at = timestamp();
    record.write_outcome = "in_progress";
    writeLedger(args.ledger, rows);
    const body =
      `@${args.reviewer} post-merge human decision required (\`${args.reason_code}\`) for merge \`${mergeSha}\`.\n\n` +
      `Needed: ${detail}\n\n` +
      "The agent is continuing safe containment and evidence collection.";
    let result;
    try {
      result = ghWrite(["pr", "comment", row.url, "--body", body]);
    } catch (e) {
      if (!(e instanceof ReviewCtlError)) throw e;
      record.write_outcome = "unknown";
      row.last_error = "post-merge dispatch comment outcome is unknown: " + e.message;
      writeLedger(args.ledger, rows);
      throw e;
    }
    if (result.returncode) {
      const message = result.stderr.trim() || result.stdout.trim() || "GitHub comment command failed";
      const rejected = rejectedWriteStatus(result);
      const graphql = (result.stderr + "\n" + result.stdout).split(/\r?\n/).some((l) => l.startsWith("GraphQL:"));
      if (rejected !== null || graphql) {
        record.write_outcome = "rejected";
        if (rejected !== null) record.http_status = rejected;
        row.last_error =
          "post-merge dispatch comment was rejected" + (rejected !== null ? ` (HTTP ${rejected})` : "") + ": " + message;
      } else {
        record.write_outcome = "unknown";
        row.last_error = "post-merge dispatch comment outcome is unknown: " + message;
      }
      writeLedger(args.ledger, rows);
      fail(row.last_error);
    }
    record.comment_url = result.stdout.trim() || null;
    record.delivered_at = timestamp();
    record.delivered = true;
    record.write_outcome = "confirmed";
    row.last_error = null;
    writeLedger(args.ledger, rows);
    return row.url;
  });
  if (url)
    printJson({ action: "post_merge_human_dispatched", reason_code: args.reason_code, reviewer: args.reviewer, url });
}

export const PROGRAM: Program<Args> = {
  prog: "deliveryctl",
  globals: { ledger: { kind: "path", default: DEFAULT_LEDGER } },
  commands: {
    due: { options: { auto: { kind: "flag" } }, run: commandDue },
    replan: { positionals: [{ name: "url" }, { name: "correction" }], run: commandReplan },
    record: { positionals: [{ name: "url" }, { name: "receipt" }], run: commandRecord },
    complete: { positionals: [{ name: "url" }], run: commandComplete },
    dispatch: {
      positionals: [{ name: "url" }],
      options: {
        reviewer: { kind: "string" },
        "reason-code": { kind: "string", required: true, choices: [...RECOVERY_HUMAN_REASON_CODES, PRODUCTION_ACTION].sort() },
        detail: { kind: "string" },
        execute: { kind: "flag" },
      },
      run: commandDispatch,
    },
    "reconcile-dispatch": {
      positionals: [{ name: "url" }],
      options: {
        "dispatch-sha256": { kind: "string", required: true },
        evidence: { kind: "string", required: true },
        execute: { kind: "flag" },
      },
      run: commandReconcileDispatch,
    },
  },
};

export const main = (argv: string[]): number => runProgram(PROGRAM, argv, [ReviewCtlError]);

if (import.meta.main) process.exitCode = main(process.argv.slice(2));

// Snapshot validation checks hashes, plan history, receipt identities and chronology
// locally. An investigation is never a receipt or a completion verdict.
export function investigationEvidence(row: Obj) {
  const history = plans(row);
  const [merge] = mergeInfo(row);
  const receipts = loadValidReceipts(row, history, root, true);
  const [missing] = completionGaps(receipts, history.current);
  return { url: row.url, status: row.status, merge, release: history.current.release,
    reason: row.delivery.investigation, receipts: receipts.map(receiptSummary), missing };
}

export function recordInvestigation(before: Obj, ledger = defaultLedger): boolean {
  const evidence = investigationEvidence(before);
  return updateDelivery(ledger, before, row => {
    if (stableStringify(investigationEvidence(row)) !== stableStringify(evidence)) fail("delivery evidence changed");
    row.delivery.investigation_check = { checked_at: timestamp(), evidence_sha256: sha256(stableStringify(evidence)),
      missing: evidence.missing };
  });
}
