import { handOff } from "../escalation.ts";
import { ACTIVE_STATUSES as ACTIVE, ALL_STATUSES as ALL } from "../../../packages/core/src/pr.ts";
import { configuredOrg, localConfig, org, writeApp } from "../lib/org.ts";
import { blockingChecks, DEFAULT_REVIEW_AGENTS } from "../../../packages/core/src/review-gate.ts";
import { reviewAction, type ActionPath } from "../../../packages/core/src/review-action.ts";
import * as store from "../lib/store.ts";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { STATE_ROOT } from "../lib/paths.ts";
import {
  exec,
  compareStrings,
  isInt,
  isObj,
  isErrno,
  MINUTE,
  nowMicros,
  type Micros,
  type Obj,
  parseTime,
  sameValue,
  ReviewCtlError,
  rstripSlash,
  sha256,
  timestamp,
  stableStringify,
  isBlank,
} from "../lib/util.ts";

export const SCHEMA_VERSION = 1;
/** The workspace that holds the ledger and its artifacts: evidence paths are relative to it. Code and config are under CODE_ROOT. */
export const ROOT = STATE_ROOT;
export const DEFAULT_LEDGER = join(ROOT, "pull_requests");
export const THREAD_METHODS = new Set(["gh", "unavailable"]);
// Hash-locked artifacts recorded before thread verification moved to gh.
export const LEGACY_THREAD_METHODS = new Set(["github-connector", "browser"]);
export const ACTIVE_STATUSES = new Set<string>(ACTIVE);
export const POST_MERGE_STATUSES = new Set([
  "merged_waiting_release",
  "release_in_progress",
  "post_release_monitoring",
  "recovering",
  "recovered_monitoring",
  "completed",
]);
// delivery_abandoned includes legacy timeouts. Reconcile those with an approved plan in deliveryctl.
export const ALL_STATUSES = new Set<string>(ALL);
export const ESCALATION_REASON_CODES = new Set([
  "required-human-identity",
  "business-risk-acceptance",
  "unavailable-evidence",
  "ambiguous-intent",
  "incident-coordination",
]);
export const RECOVERY_HUMAN_REASON_CODES = new Set([
  "irreversible-data-loss",
  "legal-privacy-customer-notification",
  "human-only-production-authentication",
  "unresolved-business-tradeoff",
]);
// Review-gate checks stay red until the agent's own commit-bound approval turns them green.
/** Host-specific checks that pass only after an approval: config `approval_gated_checks`. */
export const approvalGatedChecks = (cfg: Record<string, any> = localConfig()): string[] =>
  Array.isArray(cfg.approval_gated_checks) ? cfg.approval_gated_checks.map(String) : [];
export const CURRENT_APPROVAL_VERIFICATIONS = new Set([
  "pending",
  "post-approval-threads-and-live-state",
]);
const PR_URL_RE =
  /^https:\/\/github\.com\/(?<owner>[^/]+)\/(?<repo>[^/]+)\/pull\/(?<number>[1-9][0-9]*)\/?$/;
export const SHA_RE = /^[0-9a-f]{40}$/;
const GH_HTTP_STATUS_RE = /\(HTTP (?<status>[1-5][0-9]{2})\)/;
const GH_FIELDS = [
  "author",
  "baseRefName",
  "baseRefOid",
  "headRefName",
  "headRefOid",
  "isDraft",
  "mergeable",
  "mergeStateStatus",
  "reviewDecision",
  "latestReviews",
  "reviews",
  "comments",
  "reviewRequests",
  "mergeCommit",
  "mergedAt",
  "state",
  "statusCheckRollup",
  "title",
  "updatedAt",
  "url",
].join(",");

export const isSha = (v: unknown): v is string => typeof v === "string" && SHA_RE.test(v);

export function parsePrUrl(url: unknown): [string, number] {
  const m = typeof url === "string" ? PR_URL_RE.exec(url) : null;
  if (!m?.groups) throw new ReviewCtlError(`invalid GitHub pull request URL: ${url}`);
  if (m.groups.owner !== org())
    throw new ReviewCtlError(`this agent is restricted to ${org()} pull requests`);
  return [`${m.groups.owner}/${m.groups.repo}`, Number(m.groups.number)];
}

export function readLedger(path: string): Obj[] {
  const rows = store.rows<unknown>(path);
  rows.forEach((row, i) => validateRow(row, `${path}#${i + 1}`));
  if (new Set((rows as Obj[]).map((r) => r.url)).size !== rows.length)
    throw new ReviewCtlError(`${path}: duplicate pull request URL`);
  return rows as Obj[];
}

/** Ledger order: priority, then added_at, then URL. */
export const sortLedger = (rows: Obj[]): Obj[] =>
  [...rows].sort((a, b) => a.priority - b.priority || compareStrings(a.added_at, b.added_at) || compareStrings(a.url, b.url));

const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;

/** Strips terminal colour from last_error and stamps last_error_at whenever the error text changes. */
export function writeLedger(path: string, rows: Obj[]): void {
  store.updateRows<Obj>(path, (stored) => {
    const before = new Map<string, unknown>(stored.map((r) => [r.url, r.last_error ?? null]));
    const now = timestamp();
    for (const row of rows) {
      if (typeof row.last_error === "string") row.last_error = row.last_error.replace(ANSI, "");
      if (!row.last_error) delete row.last_error_at;
      else if (before.get(row.url) !== row.last_error || !row.last_error_at) row.last_error_at = now;
    }
    return sortLedger(rows);
  }, (r) => r.url);
}

export function validateRow(row: unknown, where = "ledger row"): void {
  if (!isObj(row)) throw new ReviewCtlError(`${where}: row must be an object`);
  const required = [
    "schema_version",
    "repository",
    "pr_number",
    "url",
    "status",
    "priority",
    "added_at",
  ];
  const missing = required.filter((k) => !(k in row)).sort();
  if (missing.length) throw new ReviewCtlError(`${where}: missing fields: ${missing.join(", ")}`);
  const [repository, number] = parsePrUrl(row.url);
  if (row.schema_version !== SCHEMA_VERSION)
    throw new ReviewCtlError(`${where}: unsupported schema_version`);
  if (row.repository !== repository || row.pr_number !== number)
    throw new ReviewCtlError(`${where}: repository or pr_number does not match URL`);
  if (!ALL_STATUSES.has(row.status))
    throw new ReviewCtlError(`${where}: invalid status: ${row.status}`);
  if (!isInt(row.priority) || !(+row.priority >= 0 && +row.priority <= 100))
    throw new ReviewCtlError(`${where}: priority must be an integer from 0 to 100`);
  parseTime(row.added_at);
  const request = row.review_request;
  if (request !== undefined && request !== null) {
    if (!isObj(request)) throw new ReviewCtlError(`${where}: review_request must be an object`);
    const missingRequest = [
      "active",
      "reviewer",
      "observed_at",
      "base_sha",
      "head_sha",
      "pr_updated_at",
    ]
      .filter((k) => !(k in request))
      .sort();
    if (missingRequest.length)
      throw new ReviewCtlError(
        `${where}: review_request missing fields: ` + missingRequest.join(", "),
      );
    if (typeof request.active !== "boolean")
      throw new ReviewCtlError(`${where}: review_request.active must be boolean`);
    if (typeof request.reviewer !== "string" || !request.reviewer)
      throw new ReviewCtlError(`${where}: review_request.reviewer must be a non-empty string`);
    for (const field of ["base_sha", "head_sha"])
      if (!isSha(request[field]))
        throw new ReviewCtlError(`${where}: review_request.${field} must be a 40-hex SHA`);
    parseTime(request.observed_at);
    parseTime(request.pr_updated_at);
  }
}

export function newRow(url: string, priority: number, now?: Micros): Obj {
  const [repository, number] = parsePrUrl(url);
  if (!(priority >= 0 && priority <= 100))
    throw new ReviewCtlError("priority must be from 0 to 100");
  return {
    schema_version: SCHEMA_VERSION,
    repository,
    pr_number: number,
    url: rstripSlash(url),
    // Mechanical intake never starts a review: an agent judges relevance first (reviewctl judge).
    status: "candidate",
    priority,
    added_at: timestamp(now),
    last_synced_at: null,
    live: null,
    evidence_path: null,
    evidence_sha256: null,
    decision: null,
    approval: null,
    last_error: null,
  };
}

export function findRow(rows: Obj[], url: string): Obj {
  const canonical = rstripSlash(url);
  const row = rows.find((r) => r.url === canonical);
  if (!row) throw new ReviewCtlError(`pull request is not in the ledger: ${canonical}`);
  return row;
}

type CheckState = "success" | "pending" | "failure";
export interface Check {
  name: string;
  state: CheckState;
  /** When the check entered its state; lets an advisory review agent's stuck pending time out. */
  since?: string;
}

/** Check names of review agents (advisory gates): config `review_agents`, else CodeRabbit. */
export const reviewAgents = (cfg: Record<string, any> = localConfig()): string[] =>
  Array.isArray(cfg.review_agents) ? cfg.review_agents.map(String) : DEFAULT_REVIEW_AGENTS;


/** `fallbackSince` (the PR's updatedAt) dates a check GitHub gives no time for, so an advisory one that never starts still times out. */
export function normalizeChecks(items: Obj[] | null | undefined, fallbackSince = ""): Check[] {
  const latest = new Map<string, [string, number, Obj]>();
  (items ?? []).forEach((item, index) => {
    const name = String(item.name || item.context || "unknown");
    const observedAt = String(item.completedAt || item.startedAt || item.createdAt || "");
    const current = latest.get(name);
    if (
      !current ||
      compareStrings(observedAt, current[0]) > 0 ||
      (observedAt === current[0] && index > current[1])
    )
      latest.set(name, [observedAt, index, item]);
  });
  const checks: Check[] = [];
  for (const [name, [, , item]] of latest) {
    let state: CheckState;
    if (item.__typename === "CheckRun" || "conclusion" in item) {
      if (item.status !== "COMPLETED") state = "pending";
      // A run cancelled before it finished (an environment approval that expired) has no verdict yet: it is re-run, not a failure.
      else if (item.conclusion === "CANCELLED") state = "pending";
      else if (["SUCCESS", "NEUTRAL", "SKIPPED"].includes(item.conclusion)) state = "success";
      else state = "failure";
    } else {
      const value = item.state;
      if (value === "SUCCESS") state = "success";
      else if (value === "PENDING" || value === "EXPECTED" || value === null || value === undefined)
        state = "pending";
      else state = "failure";
    }
    const since = String(item.completedAt || item.startedAt || item.createdAt || fallbackSince || "");
    checks.push(since ? { name, state, since } : { name, state });
  }
  return checks.sort((a, b) => compareStrings(a.name, b.name));
}

export function validateLive(row: Obj, live: unknown): asserts live is Obj {
  if (!isObj(live)) throw new ReviewCtlError("live PR state must be an object");
  if (rstripSlash(live.url ?? "") !== row.url)
    throw new ReviewCtlError("live PR URL does not match the ledger");
  for (const field of ["baseRefOid", "headRefOid"])
    if (!SHA_RE.test(live[field] ?? ""))
      throw new ReviewCtlError(`live ${field} is missing or invalid`);
  if (!["OPEN", "CLOSED", "MERGED"].includes(live.state))
    throw new ReviewCtlError("live PR state is missing or invalid");
  if (typeof live.isDraft !== "boolean")
    throw new ReviewCtlError("live draft state is missing or invalid");
  if (!Array.isArray(live.checks)) throw new ReviewCtlError("live checks are missing or invalid");
  for (const check of live.checks)
    if (
      !isObj(check) ||
      typeof check.name !== "string" ||
      !["success", "pending", "failure"].includes(check.state)
    )
      throw new ReviewCtlError("live check entry is invalid");
}

/** Per author, keep the latest decisive review if it still requests changes. */
export function standingChangeRequests(reviews: Obj[]) {
  const latest = new Map<string, Obj>();
  const sorted = reviews
    .map((r, i) => [r, i] as const)
    .sort(([a, i], [b, j]) => compareStrings(a.submittedAt || "", b.submittedAt || "") || i - j)
    .map(([r]) => r);
  for (const review of sorted)
    if (["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(review.state))
      latest.set(review.author?.login?.toLowerCase() || "", review);
  return [...latest.entries()]
    .sort(([a], [b]) => compareStrings(a, b))
    .filter(([, review]) => review.state === "CHANGES_REQUESTED")
    .map(([login, review]) => ({
      login, commit: review.commit?.oid || "", id: review.id, databaseId: review.fullDatabaseId ?? review.databaseId ?? review.url?.split('#pullrequestreview-')[1], submitted_at: review.submittedAt,
      body_sha256: typeof review.body === "string" ? sha256(review.body) : undefined,
    }));
}

/** When the PR author last wrote on the PR; a thread reply reaches GitHub as a COMMENTED review of theirs. */
export function authorRepliedAt(payload: Obj): string | null {
  const author = payload.author?.login;
  if (!author) return null;
  const times = [
    ...(payload.reviews ?? []).map((r: Obj) => [r.author?.login, r.submittedAt]),
    ...(payload.comments ?? []).map((c: Obj) => [c.author?.login, c.createdAt]),
  ].filter(([login, at]) => login === author && at).map(([, at]) => String(at));
  return times.sort(compareStrings).at(-1) ?? null;
}

/** The author wrote after my confirmed change request on the current head, so the request needs another look. */
export function repliedToChangeRequest(row: Obj, live: Obj): boolean {
  const cr = row.change_request || {};
  return cr.write_outcome === "confirmed" && !isBlank(cr.submitted_at) && sameValue(cr.head_sha, live.headRefOid) &&
    !isBlank(live.authorRepliedAt) && parseTime(live.authorRepliedAt) > parseTime(cr.submitted_at);
}

export interface GhResult {
  returncode: number;
  stdout: string;
  stderr: string;
}

export class GhTimeout extends ReviewCtlError {}

/** Raises Node's spawn errors (e.g. ENOENT) so callers treat them as OSError. */
export function runGh(
  args: string[],
  opts: { input?: string; timeoutSec?: number; app?: string } = {},
): GhResult | "timeout" {
  // Task runners reorder PATH, so launchd pins the token-injecting gh wrapper explicitly.
  const r = exec([process.env.REVIEWCTL_GH || "gh", ...args], {
    input: opts.input,
    timeoutMs: (opts.timeoutSec ?? 60) * 1000,
    env: opts.app ? { ...process.env, GHTKN_APP: opts.app } : undefined,
  });
  if (r.timedOut) return "timeout";
  return { returncode: r.code, stdout: r.stdout, stderr: r.stderr };
}

export function ghView(url: string, timeoutSec = 60): Obj {
  const result = runGh(["pr", "view", url, "--json", GH_FIELDS], { timeoutSec });
  if (result === "timeout") throw new GhTimeout("gh pr view timed out");
  if (result.returncode)
    throw new ReviewCtlError(
      result.stderr.trim() || result.stdout.trim() || "gh pr view failed",
    );
  let payload: Obj;
  try {
    payload = JSON.parse(result.stdout);
  } catch {
    // gh exits 0 with truncated output under GitHub load; transient, so one bad PR never aborts a sync.
    throw new GhTimeout("gh pr view returned truncated JSON");
  }
  payload.checks = normalizeChecks(payload.statusCheckRollup ?? [], payload.updatedAt ?? "");
  delete payload.statusCheckRollup;
  payload.changeRequestReviews = standingChangeRequests(payload.reviews ?? []);
  payload.authorRepliedAt = authorRepliedAt(payload);
  // Keep just the decisive fields. latestReviews can omit the commit oid.
  payload.reviews = (payload.reviews ?? []).map(({ id, author, state, commit, submittedAt, url, databaseId, fullDatabaseId }: Obj) =>
    ({ id, url, databaseId, fullDatabaseId, author: { login: author?.login }, state, commit: { oid: commit?.oid }, submittedAt }));
  payload.lastDiscussionAt = [
    ...(payload.comments ?? []).map((c: Obj) => c.updatedAt ?? c.createdAt),
    ...payload.reviews.filter((r: Obj) => r.state !== "APPROVED").map((r: Obj) => r.submittedAt),
  ].filter(Boolean).sort().at(-1) ?? null;
  delete payload.comments;
  return payload;
}

export function ghReviews(url: string): Obj[] {
  const result = runGh(["pr", "view", url, "--json", "reviews"]);
  if (result === "timeout") throw new ReviewCtlError("gh pr view reviews timed out");
  if (result.returncode)
    throw new ReviewCtlError(
      result.stderr.trim() || result.stdout.trim() || "gh pr view reviews failed",
    );
  let reviews: unknown;
  try {
    const parsed = JSON.parse(result.stdout);
    if (!isObj(parsed)) throw new TypeError();
    reviews = parsed.reviews;
  } catch {
    throw new ReviewCtlError("GitHub reviews response was not valid JSON");
  }
  if (!Array.isArray(reviews) || reviews.some((r) => !isObj(r)))
    throw new ReviewCtlError("GitHub reviews response is missing or invalid");
  return reviews;
}

/** Writes pick the configured write app themselves: an empty or read GHTKN_APP from the caller's shell gets a 403. */
export function ghWrite(args: string[], input?: string): GhResult {
  const result = runGh(args, { input, app: writeApp(localConfig(), configuredOrg()) });
  if (result === "timeout") throw new ReviewCtlError("GitHub write command timed out");
  return result;
}

/** A definitive GitHub rejection status; ambiguous writes return null. */
export function rejectedWriteStatus(result: GhResult): number | null {
  const message = [result.stderr, result.stdout].filter(Boolean).join("\n");
  const m = GH_HTTP_STATUS_RE.exec(message);
  if (!m?.groups) return null;
  const status = Number(m.groups.status);
  return status >= 400 && status < 500 && status !== 408 ? status : null;
}

export const failureMessage = (result: GhResult, fallback: string): string =>
  result.stderr.trim() || result.stdout.trim() || fallback;

export function ghCommitReview(
  row: Obj,
  commitSha: string,
  event: string,
  body: string,
): [GhResult, Obj | null] {
  if (event !== "APPROVE" && event !== "REQUEST_CHANGES")
    throw new ReviewCtlError(`unsupported review event: ${event}`);
  if (!isSha(commitSha)) throw new ReviewCtlError("review commit SHA is invalid");
  const [repository, number] = parsePrUrl(row.url);
  const payload = stableStringify({ body, commit_id: commitSha, event });
  const result = ghWrite(
    [
      "api",
      "--method",
      "POST",
      `repos/${repository}/pulls/${number}/reviews`,
      "--header",
      "Accept: application/vnd.github+json",
      "--input",
      "-",
    ],
    payload,
  );
  if (result.returncode) return [result, null];
  let response: unknown;
  try {
    response = JSON.parse(result.stdout);
  } catch {
    throw new ReviewCtlError("GitHub review response was not valid JSON");
  }
  const expectedState = event === "APPROVE" ? "APPROVED" : "CHANGES_REQUESTED";
  if (!isObj(response) || response.commit_id !== commitSha || response.state !== expectedState)
    throw new ReviewCtlError(
      "GitHub review response did not confirm the requested commit and state",
    );
  return [result, response];
}

export function compactReviewText(value: string, limit: number): string {
  const text = value.trim()
    .split(/[\s\u001c-\u001f\u0085]+/)
    .filter(Boolean)
    .join(" ");
  const chars = [...text];
  if (chars.length <= limit) return text;
  return (
    chars
      .slice(0, limit - 1)
      .join("")
      .replace(/[\s\u001c-\u001f\u0085]+$/, "") + "…"
  );
}

export function approvalBody(artifact: Obj, _live: Obj): string {
  if (artifact.deterministic === true) return "LGTM!";
  const notes = artifact.notes;
  if (typeof notes !== "string" || !notes.trim())
    throw new ReviewCtlError(
      "approval evidence needs a concise Japanese notes summary of the change",
    );
  // Cut the first sentence before truncating, so a long first sentence is
  // shortened with an ellipsis instead of being cut at a later ". ". A ". "
  // that follows another "." (as in "a path with .. in it") ends no sentence.
  const first = compactReviewText(notes, Number.MAX_SAFE_INTEGER).split(/。|(?<!\.)\. /)[0];
  const summary = compactReviewText(first, 240);
  const coverage = artifact.coverage;
  const evidence = ((coverage.test_evidence || []) as string[])
    .filter((item) => !item.startsWith("GitHub current-head checks:"))
    .map((item) => compactReviewText(item, 140))
    .slice(0, 2);
  const verification =
    coverage.tests === "not_applicable"
      ? compactReviewText(coverage.tests_not_applicable_reason, 180)
      : evidence.join("、");
  if (!verification)
    throw new ReviewCtlError("approval evidence needs concrete verification details");
  return ["LGTMです。", `- ${summary}`, `- ${verification}`].join("\n");
}

export function ghDismissReview(
  row: Obj,
  reviewId: number,
  commitSha: string,
  message: string,
): [GhResult, Obj | null] {
  if (!isInt(reviewId) || reviewId < 1)
    throw new ReviewCtlError("review ID must be a positive integer");
  if (!isSha(commitSha)) throw new ReviewCtlError("review commit SHA is invalid");
  const [repository, number] = parsePrUrl(row.url);
  const payload = stableStringify({ event: "DISMISS", message });
  const result = ghWrite(
    [
      "api",
      "--method",
      "PUT",
      `repos/${repository}/pulls/${number}/reviews/${reviewId}/dismissals`,
      "--header",
      "Accept: application/vnd.github+json",
      "--input",
      "-",
    ],
    payload,
  );
  if (result.returncode) return [result, null];
  let response: unknown;
  try {
    response = JSON.parse(result.stdout);
  } catch {
    throw new ReviewCtlError("GitHub dismissal response was not valid JSON");
  }
  if (
    !isObj(response) ||
    response.id !== reviewId ||
    response.commit_id !== commitSha ||
    response.state !== "DISMISSED" ||
    response.html_url !== `${row.url}#pullrequestreview-${reviewId}` ||
    typeof response.node_id !== "string"
  )
    throw new ReviewCtlError(
      "GitHub dismissal response did not confirm the requested review and commit",
    );
  return [result, response];
}

export function within(root: string, path: string): string | null {
  const rel = relative(realpathOr(root), path);
  return rel === "" || (!rel.startsWith(".." + sep) && rel !== ".." && !isAbsolute(rel))
    ? rel || "."
    : null;
}

function realpathOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** Path.resolve(): follow symlinks for the existing prefix, keep the rest lexical. */
export function resolveReal(path: string): string {
  const absolute = resolve(path);
  let head = absolute;
  const tail: string[] = [];
  while (!existsSync(head) && dirname(head) !== head) {
    tail.unshift(head.slice(dirname(head).length).replace(/^\//, ""));
    head = dirname(head);
  }
  return join(realpathOr(head), ...tail);
}

export function loadArtifact(row: Obj, root = ROOT): Obj | null {
  const rel = row.evidence_path;
  if (!rel) return null;
  const path = resolveReal(join(root, rel));
  if (within(root, path) === null) throw new ReviewCtlError("evidence_path escapes the workspace");
  let payload: Buffer;
  let artifact: unknown;
  try {
    payload = readFileSync(path);
    artifact = JSON.parse(payload.toString("utf8"));
  } catch (e) {
    // A deleted frozen record is the same as no evidence: the row goes back to review instead of erroring forever.
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new ReviewCtlError(
      `cannot read evidence artifact ${rel}: ${isErrno(e) ? (e as Error).message : (e as Error).message}`,
    );
  }
  const expected = row.evidence_sha256;
  if (typeof expected !== "string" || !/^[0-9a-f]{64}$/.test(expected))
    throw new ReviewCtlError("recorded evidence SHA-256 is missing or invalid");
  if (sha256(payload) !== expected)
    throw new ReviewCtlError("evidence artifact changed after it was recorded");
  validateArtifact(artifact, row.url, { recorded: true });
  return currentGeneration(row, artifact as Obj) ? artifact as Obj : null;
}

const nonEmptyString = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

export function requireStringList(
  value: unknown,
  field: string,
  opts: { allowEmpty?: boolean } = {},
): void {
  if (
    !Array.isArray(value) ||
    (!opts.allowEmpty && (!value.length || value.some((i) => !nonEmptyString(i))))
  )
    throw new ReviewCtlError(`${field} must be a list of non-empty strings`);
  if (opts.allowEmpty && value.some((i) => !nonEmptyString(i)))
    throw new ReviewCtlError(`${field} must contain only non-empty strings`);
}

export function validateDeliveryPlan(delivery: unknown): void {
  if (!isObj(delivery)) throw new ReviewCtlError("delivery must be an object");
  const { release, monitoring, recovery } = delivery;
  if (![release, monitoring, recovery].every(isObj))
    throw new ReviewCtlError("delivery release, monitoring, and recovery must be objects");
  const mode = release.mode;
  if (!["github-actions", "external", "not_applicable"].includes(mode))
    throw new ReviewCtlError(
      "delivery.release.mode must be github-actions, external, or not_applicable",
    );
  if (mode === "not_applicable") {
    if (!nonEmptyString(release.reason))
      throw new ReviewCtlError("not_applicable release requires a reason");
  } else {
    if (!nonEmptyString(release.identifier))
      throw new ReviewCtlError("applicable release requires an identifier");
    if (!nonEmptyString(release.environment))
      throw new ReviewCtlError("applicable release requires an environment");
  }
  const window = monitoring.window_minutes;
  if (!isInt(window) || !(window >= 30 && window <= 10080))
    throw new ReviewCtlError("delivery monitoring window must be 30..10080 minutes");
  const signals = monitoring.signals;
  if (!Array.isArray(signals) || (mode !== "not_applicable" && !signals.length))
    throw new ReviewCtlError("applicable release requires monitoring signals");
  if (mode === "not_applicable" && signals.length)
    throw new ReviewCtlError("not_applicable release cannot declare monitoring signals");
  const names: string[] = [];
  for (const signal of signals) {
    if (!isObj(signal)) throw new ReviewCtlError("each monitoring signal must be an object");
    for (const field of ["name", "source", "healthy_when", "failure_when"])
      if (!nonEmptyString(signal[field]))
        throw new ReviewCtlError(`monitoring signal ${field} is required`);
    names.push(signal.name);
  }
  if (new Set(names).size !== names.length)
    throw new ReviewCtlError("monitoring signal names must be unique");
  const strategy = recovery.preferred_strategy;
  if (
    !["rollback", "feature-flag", "hotfix", "compatibility", "redeploy", "not_applicable"].includes(
      strategy,
    )
  )
    throw new ReviewCtlError("delivery recovery strategy is invalid");
  if (mode === "not_applicable" && strategy !== "not_applicable")
    throw new ReviewCtlError("non-releasing changes require not_applicable recovery");
  if (mode !== "not_applicable" && strategy === "not_applicable")
    throw new ReviewCtlError("applicable release requires a recovery strategy");
  const allowEmpty = strategy === "not_applicable";
  requireStringList(recovery.procedure ?? [], "delivery.recovery.procedure", { allowEmpty });
  requireStringList(recovery.verification ?? [], "delivery.recovery.verification", { allowEmpty });
  if (
    strategy === "not_applicable" &&
    (!isBlank(recovery.procedure) || !isBlank(recovery.verification))
  )
    throw new ReviewCtlError("not_applicable recovery must use empty procedure and verification");
  requireStringList(recovery.human_boundaries ?? [], "delivery.recovery.human_boundaries", {
    allowEmpty: true,
  });
  const boundaries: string[] = recovery.human_boundaries ?? [];
  if (new Set(boundaries).size !== boundaries.length)
    throw new ReviewCtlError("delivery recovery human boundaries must be unique");
  const unknown = [...new Set(boundaries)]
    .filter((b) => !RECOVERY_HUMAN_REASON_CODES.has(b))
    .sort(compareStrings);
  if (unknown.length)
    throw new ReviewCtlError(
      "delivery recovery human boundaries contain unsupported reason codes: " + unknown.join(", "),
    );
  if (strategy === "not_applicable" && boundaries.length)
    throw new ReviewCtlError("not_applicable recovery cannot declare human-only boundaries");
}

export const deliveryPlanDigest = (delivery: Obj): string =>
  sha256(stableStringify(delivery));

const WORKFLOW_DIR = ".github/workflows";
const WORKFLOWS_QUERY =
  "query($owner:String!,$name:String!,$expression:String!){repository(owner:$owner,name:$name){object(expression:$expression){__typename ... on Tree{entries{name type object{... on Blob{text isTruncated isBinary}}}}}}}";

export type GhRunner = typeof runGh;

/** The name GitHub reports for a workflow file (`gh run view --json workflowName`): its `name:`, or its path when unset. */
function workflowName(path: string, entry: Obj): string {
  const blob = entry.object;
  if (!isObj(blob) || typeof blob.text !== "string" || blob.isBinary === true)
    throw new ReviewCtlError(`cannot read ${path}: GitHub returned no text for it`);
  if (blob.isTruncated !== false) throw new ReviewCtlError(`cannot read ${path}: GitHub truncated its content`);
  let workflow: unknown;
  try {
    workflow = Bun.YAML.parse(blob.text);
  } catch {
    throw new ReviewCtlError(`cannot read ${path}: it is not valid YAML`);
  }
  if (!isObj(workflow)) throw new ReviewCtlError(`cannot read ${path}: it is not a YAML mapping`);
  const name = workflow.name;
  if (name === undefined || name === null || name === "") return path;
  if (typeof name !== "string") throw new ReviewCtlError(`cannot read ${path}: its name is not a string`);
  return name;
}

/** Keep verified names even when another blob is unreadable. */
export function ghWorkflowNames(repository: string, rev: string, run: GhRunner = runGh, errors: string[] = []): string[] {
  if (!isSha(rev) && !/^refs\/pull\/\d+\/merge$/.test(rev)) throw new ReviewCtlError("workflow revision is invalid");
  const [owner, name] = repository.split("/");
  const result = run(
    ["api", "graphql", "-f", `owner=${owner}`, "-f", `name=${name}`, "-f", `expression=${rev}:${WORKFLOW_DIR}`, "-f", `query=${WORKFLOWS_QUERY}`],
    { timeoutSec: 30 },
  );
  if (result === "timeout") throw new ReviewCtlError("workflow lookup timed out");
  if (result.returncode)
    throw new ReviewCtlError("workflow lookup failed: " + failureMessage(result, "gh api graphql failed"));
  let payload: unknown;
  try {
    payload = JSON.parse(result.stdout);
  } catch {
    throw new ReviewCtlError("workflow lookup returned invalid JSON");
  }
  if (!isObj(payload) || payload.errors || !isObj(payload.data) || !isObj(payload.data.repository))
    throw new ReviewCtlError("workflow lookup returned no repository data");
  const tree = payload.data.repository.object;
  if (tree === null) return [];
  if (!isObj(tree) || tree.__typename !== "Tree" || !Array.isArray(tree.entries))
    throw new ReviewCtlError(`${WORKFLOW_DIR} is not a directory at ${rev}`);
  const files = tree.entries.filter((e: unknown) => isObj(e) && e.type === "blob" && /\.ya?ml$/.test(String(e.name)));
  const names: string[] = [];
  for (const file of files) {
    try {
      names.push(workflowName(`${WORKFLOW_DIR}/${file.name}`, file));
    } catch (e) {
      if (!(e instanceof ReviewCtlError)) throw e;
      errors.push(e.message);
    }
  }
  return names;
}

/** The tree that a merge would produce decides: it has what main added since and lacks what the PR removes.
 * GitHub has no such tree for a conflicting PR, so the head stands in for it. */
export function requireReleaseWorkflow(row: Obj, delivery: Obj, run: GhRunner = runGh): void {
  const release = delivery.release;
  if (release.mode !== "github-actions") return;
  const [repo, number] = parsePrUrl(row.url);
  const names = new Set<string>(), errors: string[] = [];
  for (const rev of [`refs/pull/${number}/merge`, row.live.headRefOid as string]) {
    try {
      for (const name of ghWorkflowNames(repo, rev, run, errors)) names.add(name);
      if (names.has(release.identifier)) return;
      if (names.size) break;
    } catch (e) {
      if (!(e instanceof ReviewCtlError)) throw e;
      errors.push(e.message);
    }
  }
  const candidates = [...names].sort(compareStrings).map(n => JSON.stringify(n)).join(", ") || "(none)";
  const field = `delivery.release.identifier ${JSON.stringify(release.identifier)}`;
  if (errors.length) {
    console.warn(`Cannot verify ${field}: ${[...new Set(errors)].join("; ")}. Known workflow names: ${candidates}`);
    return;
  }
  throw new ReviewCtlError(`${field} is not a workflow name once this PR is merged; workflow names: ${candidates}`);
}

export function validateArtifact(
  artifact: unknown,
  expectedUrl?: string | null,
  opts: { recorded?: boolean } = {},
): asserts artifact is Obj {
  if (!isObj(artifact)) throw new ReviewCtlError("evidence artifact must be an object");
  // Records frozen before the rename still say human_required / human_dispatch.
  if (opts.recorded) {
    if (artifact.verdict === "human_required") artifact.verdict = "escalation";
    if ("human_dispatch" in artifact && !("escalation" in artifact)) artifact.escalation = artifact.human_dispatch;
  }
  const required = [
    "schema_version",
    "url",
    "base_sha",
    "head_sha",
    "reviewed_at",
    "verdict",
    "coverage",
    "review_threads",
    "findings",
    "escalation",
    "delivery",
  ];
  const missing = required.filter((k) => !(k in artifact)).sort();
  if (missing.length) throw new ReviewCtlError(`evidence artifact missing: ${missing.join(", ")}`);
  parsePrUrl(artifact.url);
  if (expectedUrl && rstripSlash(artifact.url) !== rstripSlash(expectedUrl))
    throw new ReviewCtlError("evidence artifact URL does not match ledger URL");
  if (artifact.schema_version !== SCHEMA_VERSION)
    throw new ReviewCtlError("unsupported evidence schema_version");
  if (!isSha(artifact.base_sha) || !isSha(artifact.head_sha))
    throw new ReviewCtlError("base_sha and head_sha must be 40 lowercase hex characters");
  parseTime(artifact.reviewed_at);
  const verdict = artifact.verdict;
  if (!["approve", "changes_requested", "escalation"].includes(verdict))
    throw new ReviewCtlError(`invalid evidence verdict: ${verdict}`);
  const coverage = artifact.coverage;
  if (!isObj(coverage)) throw new ReviewCtlError("coverage must be an object");
  for (const key of ["diff", "security"])
    if (!["pass", "incomplete"].includes(coverage[key]))
      throw new ReviewCtlError(`coverage.${key} must be pass or incomplete`);
  const tests = coverage.tests;
  if (!["pass", "not_applicable", "incomplete"].includes(tests))
    throw new ReviewCtlError("coverage.tests must be pass, not_applicable, or incomplete");
  const testEvidence = coverage.test_evidence;
  if (
    tests === "pass" &&
    (!Array.isArray(testEvidence) ||
      !testEvidence.length ||
      testEvidence.some((i) => !nonEmptyString(i)))
  )
    throw new ReviewCtlError("passing tests require non-empty string test_evidence");
  if (tests === "not_applicable" && !nonEmptyString(coverage.tests_not_applicable_reason))
    throw new ReviewCtlError("not_applicable tests require a reason");
  const threads = artifact.review_threads;
  if (!isObj(threads)) throw new ReviewCtlError("review_threads must be an object");
  const unresolved = threads.unresolved;
  if (unresolved !== undefined && unresolved !== null && (!isInt(unresolved) || unresolved < 0))
    throw new ReviewCtlError("review_threads.unresolved must be null or a non-negative integer");
  const methods = new Set([...THREAD_METHODS, ...(opts.recorded ? LEGACY_THREAD_METHODS : [])]);
  if (!methods.has(threads.method))
    throw new ReviewCtlError("review thread method must be gh or unavailable");
  if (threads.method === "unavailable") {
    if (
      (unresolved ?? null) !== null ||
      (threads.verified_at ?? null) !== null ||
      (threads.pr_updated_at ?? null) !== null
    )
      throw new ReviewCtlError("unavailable review threads must use null values");
  } else {
    parseTime(threads.verified_at);
    parseTime(threads.pr_updated_at);
  }
  if (threads.method === "unavailable" && verdict !== "escalation")
    throw new ReviewCtlError("unavailable review threads require escalation");
  if (!Array.isArray(artifact.findings)) throw new ReviewCtlError("findings must be a list");
  for (const finding of artifact.findings) {
    if (!isObj(finding)) throw new ReviewCtlError("each finding must be an object");
    if (
      !["critical", "high", "medium", "low"].includes(String(finding.severity ?? "").toLowerCase())
    )
      throw new ReviewCtlError("finding severity must be Critical, High, Medium, or Low");
    if (!["open", "resolved"].includes(finding.status))
      throw new ReviewCtlError("finding status must be open or resolved");
    if (!nonEmptyString(finding.summary))
      throw new ReviewCtlError("finding summary must be a non-empty string");
  }
  const dispatch = artifact.escalation;
  if (!isObj(dispatch)) throw new ReviewCtlError("escalation must be an object");
  const escalate = dispatch.required;
  if (typeof escalate !== "boolean")
    throw new ReviewCtlError("escalation.required must be boolean");
  if (verdict === "escalation") {
    if (!escalate || !ESCALATION_REASON_CODES.has(dispatch.reason_code))
      throw new ReviewCtlError("escalation needs an allowed reason code");
    if (!nonEmptyString(dispatch.detail))
      throw new ReviewCtlError("escalation needs detail");
    if (!opts.recorded) {
      // A first-line worker hands the PR to the escalate runner; that runner never passes it on.
      handOff("review", dispatch.detail);
      throw new ReviewCtlError("escalation runner must decide: record approve or changes_requested");
    }
  } else if (escalate)
    throw new ReviewCtlError("escalation.required conflicts with verdict");
  if (verdict === "approve") {
    for (const key of ["diff", "security"])
      if (coverage[key] !== "pass")
        throw new ReviewCtlError(`approve requires coverage.${key}=pass`);
    if (tests === "incomplete")
      throw new ReviewCtlError("approve requires completed test coverage");
    if (
      !sameValue(threads.unresolved, 0) ||
      threads.method === "unavailable" ||
      (threads.verified_at ?? null) === null ||
      (threads.pr_updated_at ?? null) === null
    )
      throw new ReviewCtlError("approve requires verified zero review threads");
  }
  validateDeliveryPlan(artifact.delivery);
}

export const blockingFindings = (artifact: Obj): Obj[] =>
  artifact.findings.filter(
    (f: Obj) =>
      f.status === "open" && ["critical", "high", "medium"].includes(f.severity.toLowerCase()),
  );

/** A change request needs a live blocker or an open blocking finding; a verdict alone may restate CI that has since gone green. */
export function unsupportedChangeRequest(row: Obj, reasons: string[], root = ROOT): boolean {
  const artifact = loadArtifact(row, root);
  return reasons.length === 1 && reasons[0] === "review evidence requests changes" && (!artifact || !blockingFindings(artifact).length);
}

/** Numeric Actions run ID, then attempt. Queue time does not order overlapping completions. */
export function compareReleaseRuns(a: Obj, b: Obj): number {
  const left = String(a.release_id), right = String(b.release_id);
  return left.length - right.length || (left < right ? -1 : left > right ? 1 : 0) ||
    (a.release_attempt ?? 0) - (b.release_attempt ?? 0);
}

/** Actions timestamps have second precision. Break ties by run, attempt and event. */
export function compareReceipts(a: Obj, b: Obj): number {
  const elapsed = parseTime(a.observed_at) - parseTime(b.observed_at);
  if (elapsed || a.type !== "release" || b.type !== "release") return elapsed;
  return compareReleaseRuns(a, b) || Number(b.status === "started") - Number(a.status === "started");
}

export function deriveDeliveryStatus(receipts: unknown): string {
  if (!Array.isArray(receipts) || receipts.some((r) => !isObj(r)))
    throw new ReviewCtlError("delivery receipts ledger field is invalid");
  let status = "merged_waiting_release";
  for (const receipt of [...receipts].sort(compareReceipts)) {
    parseTime(receipt.observed_at);
    const type = receipt.type;
    if (type === "release") {
      const next = (
        {
          started: "release_in_progress",
          succeeded: "post_release_monitoring",
          failed: "recovering",
        } as Obj
      )[receipt.status];
      if (next === undefined) throw new Error(`KeyError: '${receipt.status}'`);
      status = next;
    } else if (type === "observation") {
      if (receipt.status === "degraded") status = "recovering";
      else if (receipt.phase === "post_release") status = "post_release_monitoring";
      else status = "recovered_monitoring";
    } else if (type === "incident") status = "recovering";
    else if (type === "recovery")
      status = receipt.status === "succeeded" ? "recovered_monitoring" : "recovering";
    else if (type !== "postmortem")
      throw new ReviewCtlError(`unsupported delivery receipt type: ${type ?? "None"}`);
  }
  return status;
}

/** The REST write returns a numeric id and node_id. gh pr view and GraphQL use the node ID. */
function receiptTime(record: Obj, at: string, submitted: string, databaseId?: number | string): boolean {
  if (!Number.isFinite(Date.parse(submitted))) return false;
  const number = record.review_id ?? /#pullrequestreview-(\d+)$/.exec(record.review_url ?? "")?.[1];
  return number && databaseId ? String(number) === String(databaseId) : Date.parse(at) === Date.parse(submitted);
}

export function matchingChangeRequest(live: Obj, cr: Obj, viewer?: Set<string>, selves = reviewLogins()): Obj | undefined {
  for (const review of live.changeRequestReviews ?? []) {
    const login = review.login?.toLowerCase();
    if (!login || review.commit !== cr.head_sha) continue;
    if (viewer ? !viewer.has(login) : cr.review_node_id ? cr.standing_login !== login : !selves.has(login)) continue;
    if (!viewer && !cr.review_node_id && !review.id && !review.body_sha256 && cr.review_id &&
        cr.review_url === live.url + "#pullrequestreview-" + cr.review_id) {
      // Old snapshots stripped the body. A confirmed REST receipt and the corresponding
      // decisive review keep the cached verdict usable until a full refresh.
      const cached = standingChangeRequests(live.reviews ?? []).find((r) => r.login === login);
      if (cached?.id && cached.commit === cr.head_sha && receiptTime(cr, cr.submitted_at, cached.submitted_at))
        return cached;
    }
    if (!review.id || !review.body_sha256 || review.body_sha256 !== cr.body_sha256 || !Number.isFinite(Date.parse(review.submitted_at))) continue;
    if (viewer || (cr.review_node_id ? cr.review_node_id === review.id && cr.submitted_at === review.submitted_at :
        receiptTime(cr, cr.submitted_at, review.submitted_at, review.databaseId))) return review;
  }
}

/** Enrich a legacy receipt only when a fresh observation identifies the exact write. */
export function bindLegacyReviews(row: Obj, live: Obj, selves = reviewLogins()): void {
  const cr = row.change_request;
  if (cr?.write_outcome === "confirmed" && !cr.review_node_id) {
    const match = matchingChangeRequest(live, cr, undefined, selves);
    if (match?.body_sha256 && match.body_sha256 === cr.body_sha256) Object.assign(cr, { standing_login: match.login, review_node_id: match.id, submitted_at: match.submitted_at });
  }
  const a = row.approval;
  if (a && !a.standing_login && ["pending", "post-approval-threads-and-live-state"].includes(a.verification)) {
    const match = approvalReview(a, live, selves);
    if (match) Object.assign(a, { standing_login: match.author.login.toLowerCase(), review_node_id: match.id, approved_at: match.submittedAt });
  }
}

export function changeRequestActive(row: Obj, live: Obj, reviewedAt?: Micros, agents: string[] = reviewAgents(), selves = reviewLogins()): boolean {
  if (live.reviewDecision !== "CHANGES_REQUESTED") return false;
  const all = live.changeRequestReviews;
  // A review agent's request on an older commit is advisory, like its checks; unresolved threads still gate.
  const isAgent = (login: unknown) => agents.some((a) => String(login || "").toLowerCase().startsWith(a.toLowerCase()));
  const staleAgent = (r: Obj) => isAgent(r.login) && !!r.commit && !sameValue(r.commit, live.headRefOid);
  if (Array.isArray(all) && all.length && all.every(staleAgent)) return false;
  // An old-head change request is superseded by approving the current head; evidence still forces re-review.
  const cr = row.change_request || {};
  if (cr.verification !== "confirmed" || cr.write_outcome !== "confirmed") return true;
  const blocking = Array.isArray(all) ? all.filter((r: Obj) => !staleAgent(r)) : all;
  if (blocking?.length !== 1) return true;
  const mine = matchingChangeRequest({ ...live, changeRequestReviews: blocking }, cr, undefined, selves);
  // Even a legacy receipt with no recoverable ID must not strand a new head.
  // This allows re-review, not confirmation of the prior write.
  if (!mine) return !!cr.review_node_id || sameValue(cr.head_sha, live.headRefOid) ||
    !cr.head_sha || blocking[0].commit !== cr.head_sha || !selves.has(blocking[0].login?.toLowerCase());
  if (sameValue(cr.head_sha, live.headRefOid)) {
    // Same head: only a re-review recorded after my request, with mine the sole blocker, supersedes it.
    let submitted = NaN;
    try { submitted = parseTime(cr.submitted_at); } catch { /* unknown time keeps it active */ }
    return !(
      reviewedAt !== undefined && submitted > 0 && reviewedAt > submitted
    );
  }
  return false;
}

/** gh pr view may leave the ID and commit blank on latestReviews. Match its decisive review by author and time. */
const reviewLogins = () => new Set<string>((localConfig().exclude_authors ?? []).map((s: string) => s.toLowerCase()));
export function standingApproval(row: Obj, selves = reviewLogins()): Obj | undefined {
  const live = row.live, head = live?.headRefOid;
  if (!head) return;
  for (const review of live.latestReviews ?? []) {
    const login = review.author?.login?.toLowerCase();
    if (!selves.has(login) || review.state !== "APPROVED") continue;
    const last = (live.reviews ?? []).findLast((r: Obj) => r.author?.login?.toLowerCase() === login &&
      ["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(r.state));
    if (last && (last.state !== "APPROVED" || last.commit?.oid !== head ||
        (review.id && last.id && last.id !== review.id) ||
        (review.submittedAt && last.submittedAt !== review.submittedAt))) continue;
    if (review.commit?.oid && review.commit.oid !== head) continue;
    if (last || review.commit?.oid === head) return last ?? review;
  }
}

export const selfApprovedHead = (row: Obj, selves?: Set<string>): boolean => !!standingApproval(row, selves);

function approvalReview(approval: Obj, live: Obj, selves = reviewLogins()): Obj | undefined {
  const reviews = live.latestReviews?.nodes ?? live.latestReviews ?? [];
  if (live.reviewDecision === "CHANGES_REQUESTED" || reviews.some((r: Obj) => r.state === "CHANGES_REQUESTED")) return;
  const login = approval.standing_login;
  const current = standingApproval({ live: { ...live, latestReviews: reviews } }, login ? new Set([login]) : selves);
  if (!current?.id || approval.head_sha !== live.headRefOid) return;
  if (login) return current.id === (approval.review_node_id ?? approval.review_id) ? current : undefined;
  if (receiptTime(approval, approval.approved_at, current.submittedAt, current.fullDatabaseId ?? current.databaseId ?? current.url?.split('#pullrequestreview-')[1])) return current;
}

export function standingReviewMatches(approval: Obj, live: Obj): boolean {
  return !!approvalReview(approval, live);
}

/** Rows and frozen artifacts predating request generations belong to generation zero. */
export const currentGeneration = (row: Obj, record: Obj): boolean =>
  (row.request_generation ?? 0) === (record.request_generation ?? 0);

export function requireCurrentEvidence(row: Obj, artifact: Obj): void {
  if (!currentGeneration(row, artifact))
    throw new ReviewCtlError("review request changed; reread the PR and threads and record the current request_generation");
}

export function decisionFor(row: Obj, action: string, reasons: string[], now?: Micros): Obj {
  return { action, reasons, at: timestamp(now), base_sha: row.live?.baseRefOid, head_sha: row.live?.headRefOid,
    evidence_sha256: row.evidence_sha256, request_generation: row.request_generation ?? 0 };
}

export function hasConfirmedApproval(row: Obj, live: Obj): boolean {
  const approval = row.approval || {};
  return (
    !!row.evidence_sha256 && currentGeneration(row, approval) && standingReviewMatches(approval, live) &&
    sameValue(approval.base_sha, live.baseRefOid) &&
    sameValue(approval.head_sha, live.headRefOid) &&
    approval.verification === "post-approval-threads-and-live-state" &&
    sameValue(approval.verified_evidence_sha256, row.evidence_sha256)
  );
}

export type Action =
  | "review"
  | "terminal"
  | "changes_requested"
  | "escalation"
  | "wait_ci"
  | "approve";

// GitHub computes mergeability lazily; UNKNOWN resolves on a later sync without a new review.
export const LAZY_MERGE_REASONS = new Set(["pull request mergeability is UNKNOWN", "pull request merge state is UNKNOWN"]);

/** A change request whose only grounds are UNKNOWN mergeability asks the author for nothing they can do. */
export function lazyOnlyChange(row: Obj, reasons: string[], root = ROOT): boolean {
  if (!reasons.length || !reasons.every((r) => LAZY_MERGE_REASONS.has(r))) return false;
  const artifact = loadArtifact(row, root);
  return !artifact || !blockingFindings(artifact).length;
}

/** A change request whose only findings name checks still pending asks the author for nothing: CI is waited on, not requested. */
export function pendingCiOnlyChange(row: Obj, reasons: string[], root = ROOT): boolean {
  if (reasons.some((r) => r !== "review evidence requests changes" && !LAZY_MERGE_REASONS.has(r))) return false;
  const artifact = loadArtifact(row, root);
  const findings = artifact ? (blockingFindings(artifact) as Obj[]) : [];
  const pending = ((row.live?.checks || []) as Check[]).filter((c) => c.state === "pending").map((c) => c.name);
  const text = (f: Obj) => `${f.location ?? ""} ${f.summary ?? ""}`;
  return findings.length > 0 && pending.length > 0 && findings.every((f) => pending.some((n) => text(f).includes(n)));
}

/** A second change request means the first did not settle the PR; one that reports failed CI on a new head is routine. */
export const repeatsChangeRequest = (row: Obj, reasons: string[]): boolean =>
  row.change_request?.write_outcome === "confirmed" &&
  (sameValue(row.change_request.head_sha, row.live?.headRefOid) || !reasons.some((r) => r.startsWith("failed checks: ")));

/** Leaves the hand-off on the row: its status stays changes_requested, which alone is no queue target. */
export function handOffReview(row: Obj, reason: string, save: () => void, hand = handOff): void {
  try {
    hand("review", reason);
  } catch (e) {
    row.handoff = { head_sha: row.live.headRefOid, base_sha: row.live.baseRefOid, at: timestamp() };
    save();
    throw e;
  }
}

/** A handed-off review on the current refs that no later verdict of mine has settled. */
export function pendingHandoff(row: Obj): boolean {
  const { handoff, live, change_request: cr, approval } = row;
  if (!handoff || live?.state !== "OPEN" || handoff.head_sha !== live.headRefOid || handoff.base_sha !== live.baseRefOid) return false;
  const after = (at: unknown) => !isBlank(at) && parseTime(at) > parseTime(handoff.at);
  return !(cr?.write_outcome === "confirmed" && after(cr.submitted_at)) && !after(approval?.approved_at);
}

/** The author wrote after the evidence read the threads, so the verdict has not seen it. */
export function unreadReply(row: Obj, root = ROOT): boolean {
  const readAt = loadArtifact(row, root)?.review_threads?.verified_at;
  return !isBlank(readAt) && !isBlank(row.live?.authorRepliedAt) && parseTime(row.live.authorRepliedAt) > parseTime(readAt);
}

/** UNSTABLE only says some check is not green. Once no check blocks the verdict, a remaining gated or advisory one explains it. */
export const unstableExplained = (state: unknown, checks: { state?: string }[], failed: number, pending: number): boolean =>
  state === "UNSTABLE" && failed === 0 && pending === 0 && checks.some((c) => c.state !== "success");

export function evaluate(
  row: Obj,
  opts: { root?: string; now?: Micros; maxAgeMinutes?: number; approvalGate?: Obj; gated?: string[] } = {},
): [Action, string[]] {
  const root = opts.root ?? ROOT;
  const current = opts.now ?? nowMicros();
  const live = row.live;
  if (!!isBlank(live)) return ["review", ["live PR state has not been synced"]];
  const state = live.state;
  if (state === "MERGED") return ["terminal", ["pull request is merged"]];
  if (state !== "OPEN") return ["terminal", [`pull request state is ${state || "unknown"}`]];
  const reasons: string[] = [];
  if (!isBlank(live.isDraft)) reasons.push("pull request is draft");
  if (live.mergeable !== "MERGEABLE")
    reasons.push(`pull request mergeability is ${live.mergeable || "unknown"}`);
  const checks: Check[] = live.checks || [];
  const confirmedApproval = hasConfirmedApproval(row, live);
  // Confirmed evidence stays valid while refs, CI and review state are unchanged; it never expires by age.
  // A review agent (CodeRabbit, ...) is advisory: rate-limited, failed or timed-out, it never holds the verdict.
  const { failed, pending } = blockingChecks(
    checks,
    current / 1000,
    reviewAgents(),
    undefined,
    opts.gated ?? approvalGatedChecks(),
  );
  if (!["CLEAN", "BLOCKED", "HAS_HOOKS"].includes(live.mergeStateStatus) &&
      !unstableExplained(live.mergeStateStatus, checks, failed.length, pending.length))
    reasons.push(`pull request merge state is ${live.mergeStateStatus || "unknown"}`);
  let failedReason: string | null = null;
  const pendingReason = pending.length ? "pending checks: " + pending.join(", ") : null;
  if (failed.length) {
    failedReason = "failed checks: " + failed.join(", ");
    reasons.push(failedReason);
  }
  const artifact = loadArtifact(row, root);
  let reviewedAtForChange: Micros | undefined;
  try { if (artifact?.verdict === "approve") reviewedAtForChange = parseTime(artifact.reviewed_at); } catch { /* integrity check reports it */ }
  const changeActive = changeRequestActive(row, live, reviewedAtForChange);
  if (changeActive) reasons.push("an active review requests changes");
  const integrity: string[] = [];
  const threadReasons: string[] = [];
  let blocking: unknown[] = [];
  let incomplete: string[] = [];
  // PR activity since the thread check is caught by pr_updated_at below, so its age only needs the evidence's limit.
  const ageLimit = (opts.maxAgeMinutes ?? 5) * MINUTE;
  if (artifact !== null) {
    if (!sameValue(artifact.base_sha, live.baseRefOid)) integrity.push("base SHA changed after review");
    if (!sameValue(artifact.head_sha, live.headRefOid)) integrity.push("head SHA changed after review");
    const reviewedAt = parseTime(artifact.reviewed_at);
    if (reviewedAt > current + MINUTE) integrity.push("review evidence timestamp is in the future");
    else if (!confirmedApproval && artifact.verdict !== "changes_requested" && !failed.length && !pending.length && current - reviewedAt > ageLimit)
      integrity.push("review evidence is stale");
  }
  const proceeds = artifact !== null && !integrity.length && artifact.verdict !== "changes_requested";
  if (proceeds) {
    const threads = artifact.review_threads;
    if (threads.method !== "unavailable") {
      const verifiedAt = parseTime(threads.verified_at);
      if (verifiedAt > current + MINUTE) threadReasons.push("review-thread verification timestamp is in the future");
      else if (!confirmedApproval && !failed.length && !pending.length && current - verifiedAt > ageLimit)
        threadReasons.push("review-thread verification is stale");
      if (!sameValue(threads.pr_updated_at, live.updatedAt)) threadReasons.push("PR activity changed after review-thread verification");
      if (!isBlank(threads.unresolved)) threadReasons.push(`${threads.unresolved} unresolved review thread(s)`);
    }
    blocking = blockingFindings(artifact);
    if (artifact.verdict === "escalation" && !["unavailable-evidence", "ambiguous-intent"].includes(artifact.escalation.reason_code))
      incomplete = ["diff", "security", "tests"].filter((f) => artifact.coverage[f] === "incomplete");
  }
  const lazy = LAZY_MERGE_REASONS;
  const mergeReasons = reasons.filter((r) => r.startsWith("pull request merge"));
  const { action, path } = reviewAction({
    artifact: artifact !== null,
    integrity: integrity.length > 0,
    verdict: artifact?.verdict ?? "approve",
    draft: !isBlank(live.isDraft),
    mergeHard: mergeReasons.some((r) => !lazy.has(r)),
    mergeLazy: mergeReasons.some((r) => lazy.has(r)),
    failed: failed.length > 0,
    pending: pending.length > 0,
    changeActive,
    threads: threadReasons.length > 0,
    blocking: blocking.length > 0,
    incident: artifact?.verdict === "escalation" && artifact.escalation.reason_code === "incident-coordination",
    incomplete: incomplete.length > 0,
  });
  if (action === "approve" && opts.approvalGate) Object.assign(opts.approvalGate, {
    evaluated_at: new Date(current / 1000).toISOString(),
    evidence_path: row.evidence_path,
    evidence_sha256: row.evidence_sha256,
    mergeable: live.mergeable, merge_state: live.mergeStateStatus,
    checks_observed: Array.isArray(live.checks) ? checks.length : null,
    observed_checks: Array.isArray(live.checks) ? checks.map(({ name, state, since }) => ({ name, state, since })) : null,
    failed: failed.length, pending: pending.length, change_requested: changeActive,
    unresolved_threads: artifact?.review_threads.unresolved ?? null,
    blocking_findings: blocking.length,
  });
  const blockingReason = blocking.length ? [`${blocking.length} unresolved blocking finding(s)`] : [];
  const dispatch = artifact?.escalation;
  const why: Record<ActionPath, () => string[]> = {
    missing: () => [...reasons, "review evidence is missing"],
    integrity: () => [...reasons, ...integrity],
    verdict_changes: () => (reasons.length ? reasons : ["review evidence requests changes"]),
    incident: () => [dispatch.reason_code, dispatch.detail],
    escalation_changes: () => [...reasons, ...threadReasons, ...blockingReason],
    escalation_failed: () => [...reasons, ...threadReasons, ...(pendingReason ? [pendingReason] : [])],
    escalation_pending: () => [...reasons, ...threadReasons, ...(incomplete.length ? ["agent review is incomplete: " + incomplete.join(", ")] : []), pendingReason!],
    escalation_blockers: () => [...reasons, ...threadReasons, ...(incomplete.length ? ["agent review is incomplete: " + incomplete.join(", ")] : [])],
    escalation: () => [dispatch.reason_code, dispatch.detail],
    changes: () => [...reasons, ...threadReasons, ...blockingReason],
    failed: () => [...reasons, ...threadReasons, ...(pendingReason ? [pendingReason] : [])],
    blockers: () => [...reasons, ...threadReasons, ...(pending.length ? [pendingReason!] : [])],
    approve: () => [],
  };
  return [action, why[path]()];
}

export const STATUS_FOR_ACTION: Record<string, string> = {
  approve: "ready_to_approve",
  changes_requested: "changes_requested",
  escalation: "escalation",
  wait_ci: "waiting_ci",
  review: "queued",
  wait: "queued",
};

const OWN_APPROVAL_SLACK = MINUTE / 12;
const DECIDED = new Set(["approved", "approval_pending_verification", "escalation"]);
const namesIn = (checks: Check[] | undefined, state: CheckState) =>
  new Set((checks ?? []).filter((c) => c.state === state).map((c) => c.name));
const newNames = (now: Set<string>, before: Set<string>) =>
  [...now].filter((n) => !before.has(n)).sort(compareStrings);

export type Event = Obj & { event: string };

/** Invalidate review work without discarding the receipts needed for reconciliation and idempotency. */
export function beginReviewRequest(row: Obj): void {
  row.request_generation = (row.request_generation ?? 0) + 1;
  row.evidence_path = row.evidence_sha256 = row.decision = null;
  if (!["candidate", "dismissed", "error", "approval_pending_verification"].includes(row.status)) row.status = "queued";
}

/** Intake is not a reconciliation. Keep unresolved writes visible to recovery. */
export function applyRequestedLive(row: Obj, live: Obj, now?: Micros): void {
  validateLive(row, live);
  const error = row.last_error;
  beginReviewRequest(row);
  applyLive(row, live, { now });
  if (live.state === "OPEN" && (row.withdrawal?.write_outcome === "unknown" ||
      row.change_request?.write_outcome === "unknown" || row.approval?.verification === "write-outcome-unknown")) {
    row.status = "error";
    row.last_error = error ?? "unknown review write outcome";
  }
}

export function applyLive(
  row: Obj,
  live: unknown,
  opts: { now?: Micros; root?: string } = {},
): Event[] {
  validateLive(row, live);
  if (live.state === "OPEN") bindLegacyReviews(row, live);
  const previous: Obj = row.live || {};
  const previousStatus = row.status;
  const previousDecision = row.decision?.action ?? null;
  const events: Event[] = [];
  let invalidated = false;
  const invalidate = (event: Event) => {
    row.evidence_path = null;
    row.evidence_sha256 = null;
    row.decision = null;
    row.status = "queued";
    events.push(event);
    invalidated = true;
  };
  if (previous.state === "CLOSED" && live.state === "OPEN") invalidate({ event: "REOPENED", url: row.url });
  const baseChanged =
    !isBlank(previous.baseRefOid) &&
    !isBlank(live.baseRefOid) &&
    previous.baseRefOid !== live.baseRefOid;
  const headChanged =
    !isBlank(previous.headRefOid) &&
    !isBlank(live.headRefOid) &&
    previous.headRefOid !== live.headRefOid;
  if (live.state === "OPEN" && previousStatus === "approved" && row.approval && !baseChanged && !headChanged && !standingReviewMatches(row.approval, live))
    invalidate({ event: "APPROVAL_WITHDRAWN", url: row.url });
  if (baseChanged) invalidate({ event: "BASE_CHANGED", url: row.url, base_sha: live.baseRefOid });
  if (headChanged) invalidate({ event: "HEAD_CHANGED", url: row.url, head_sha: live.headRefOid });
  // Back to draft means the author is still working; drop the verdict so the ready PR is reviewed afresh.
  if (previous.isDraft === false && live.isDraft === true && live.state === "OPEN") {
    if (!invalidated) invalidate({ event: "DRAFTED", url: row.url });
    else events.push({ event: "DRAFTED", url: row.url });
    if (row.approval) row.approval.verification = "pending";
  }
  // GitHub can serve the pre-approval updatedAt during post-approval verification; the bump that then
  // arrives is this ledger's own approval, and anything up to it preceded that verification.
  // GitHub stamps that bump up to a few seconds after the review's submitted_at (observed: 1s).
  const discussionChanged = !sameValue(previous.lastDiscussionAt, live.lastDiscussionAt) &&
    (!isBlank(previous.lastDiscussionAt) || (!isBlank(live.lastDiscussionAt) && !isBlank(previous.updatedAt) &&
      parseTime(live.lastDiscussionAt) >= parseTime(previous.updatedAt)));
  const ownApprovalUpdate =
    hasConfirmedApproval(row, live) &&
    !isBlank(live.updatedAt) &&
    !isBlank(row.approval?.approved_at) &&
    !discussionChanged &&
    sameValue(previous.authorRepliedAt, live.authorRepliedAt) &&
    (!row.approval.verified_at || parseTime(live.updatedAt) <= parseTime(row.approval.verified_at)) &&
    parseTime(live.updatedAt) <= parseTime(row.approval.approved_at) + OWN_APPROVAL_SLACK;
  // Merging or closing bumps updatedAt; the verdict and its evidence are history now, not stale.
  if (
    live.state === "OPEN" &&
    !isBlank(previous) &&
    DECIDED.has(previousStatus) &&
    (!sameValue(previous.updatedAt, live.updatedAt) || discussionChanged) &&
    !ownApprovalUpdate &&
    !baseChanged &&
    !headChanged
  )
    invalidate({ event: "PR_UPDATED", url: row.url });
  if (
    live.state === "OPEN" &&
    previousStatus === "changes_requested" &&
    !invalidated &&
    !sameValue(previous.authorRepliedAt, live.authorRepliedAt) &&
    repliedToChangeRequest(row, live)
  )
    invalidate({ event: "AUTHOR_REPLIED", url: row.url });

  const newFailures = newNames(
    namesIn(live.checks, "failure"),
    namesIn(previous.checks, "failure"),
  );
  if (newFailures.length) {
    if (DECIDED.has(previousStatus) && !invalidated)
      invalidate({ event: "CI_INVALIDATED_DECISION", url: row.url });
    events.push({ event: "CI_FAILED", url: row.url, checks: newFailures });
  }
  const newPending = newNames(namesIn(live.checks, "pending"), namesIn(previous.checks, "pending"));
  if (newPending.length && DECIDED.has(previousStatus) && !invalidated)
    invalidate({ event: "CI_PENDING", url: row.url, checks: newPending });

  if (
    live.reviewDecision === "CHANGES_REQUESTED" &&
    previous.reviewDecision !== "CHANGES_REQUESTED"
  ) {
    if (DECIDED.has(previousStatus) && !invalidated)
      invalidate({ event: "REVIEW_INVALIDATED_DECISION", url: row.url });
    events.push({ event: "CHANGES_REQUESTED", url: row.url });
  }

  row.live = live;
  // GitHub answers UNKNOWN while it recomputes, so the last computed conflict is kept beside it.
  if (live.mergeable === "CONFLICTING") row.conflict_head = live.headRefOid;
  else if (live.mergeable === "MERGEABLE") delete row.conflict_head;
  row.last_synced_at = timestamp(opts.now);
  if (!row.delivery?.missing_workflow && !row.delivery?.abandoned) row.last_error = null;
  // Merging is the author's call; a merge-ready PR counts as merged for flow (scripts/flow-efficiency.ts).
  if (live.state === "OPEN" && isMergeReady(live) && !row.mergeable_at) row.mergeable_at = timestamp(opts.now);
  if (live.state === "MERGED") {
    if (!("delivery" in row)) row.delivery = {};
    const delivery = row.delivery;
    const receipts = delivery.receipts ?? [];
    if (row.status !== "completed" && row.status !== "delivery_abandoned")
      row.status = !isBlank(receipts)
        ? deriveDeliveryStatus(receipts)
        : POST_MERGE_STATUSES.has(row.status)
          ? row.status
          : "merged_waiting_release";
    if (previous.state !== "MERGED") {
      delivery.merge = {
        commit_sha: live.mergeCommit?.oid ?? null,
        merged_at: live.mergedAt ?? null,
        detected_at: timestamp(opts.now),
      };
      events.push({ event: "MERGED", url: row.url, merge_sha: live.mergeCommit?.oid ?? null });
    }
  } else if (live.state !== "OPEN") {
    row.status = "closed";
    events.push({ event: "CLOSED", url: row.url });
  } else if (!DECIDED.has(row.status)) {
    const [action, reasons] = evaluate(row, { root: opts.root, now: opts.now });
    if (action === "approve" && hasConfirmedApproval(row, live)) {
      row.decision = decisionFor(row, "approved", [], opts.now);
      row.status = "approved";
    } else {
      row.decision = decisionFor(row, action, reasons, opts.now);
      row.status = STATUS_FOR_ACTION[action] ?? row.status;
    }
    if (action === "approve" && !hasConfirmedApproval(row, live) && previousDecision !== "approve")
      events.push({ event: "APPROVAL_CANDIDATE", url: row.url });
  }
  return events;
}

export type Viewer = (url: string) => Obj;

const syncError = (e: unknown): string | null => {
  if (e instanceof ReviewCtlError) return e.message;
  if (e instanceof SyntaxError) return e.message;
  if (isErrno(e)) return (e as Error).message;
  return null;
};

// Credential or network outages are agent-wide, not per-PR review work.
export const UNAVAILABLE_RE =
  /ghtkn (?:failed|agent is locked)|error connecting to api\.github\.com|HTTP 401|TLS handshake timeout|unexpected EOF|connection reset|operation timed out|refresh token|Bad credentials|SAML enforcement|token's access was revoked|gh auth login|GH_TOKEN environment variable|(?:ip|vpn)-guard:|(?:ipg|vpng)_check|command not found|secondary rate limit|API rate limit (?:already )?exceeded|HTTP 50\d|gh pr view timed out|i\/o timeout|connect: connection refused|can't assign requested address|no route to host|http2: client conn could not be established|Something went wrong while executing your query/;

// A frozen evidence file that was deleted: loadArtifact now reads it as no evidence, so sync resumes these rows without --url.
export const EVIDENCE_MISSING_RE = /^cannot read evidence artifact .*: ENOENT\b/;
// GitHub answers a token-scope or auth glitch with "Could not resolve to a Repository" for a repo that exists; the row is retried, the run is not halted.
export const REPO_UNRESOLVED_RE = /^GraphQL: Could not resolve to a Repository with the name '[^']+'\. \(repository\)$/;
export const EVIDENCE_ESCAPE_RE = /^evidence_path escapes the workspace$/;

/** A relative evidence_path without `..`: it can only escape when resolved under a foreign ROOT (a reviewctl run from a temp checkout). */
export function evidencePathConfined(rel: unknown): boolean {
  return typeof rel === "string" && rel !== "" && !isAbsolute(rel) && !rel.split(/[\\/]/).includes("..");
}

/** Evidence errors that depend on where reviewctl ran, not on the row: sync retries them from the real ROOT. */
export function evidenceErrorRetryable(row: Obj): boolean {
  const e = String(row.last_error ?? "");
  return EVIDENCE_MISSING_RE.test(e) || (EVIDENCE_ESCAPE_RE.test(e) && evidencePathConfined(row.evidence_path));
}

export const WITHDRAWAL_STARTED = "guarded review withdrawal started; write outcome is not yet confirmed";

export function syncRetriesError(row: Obj): boolean {
  const error = String(row.last_error ?? "");
  return REPO_UNRESOLVED_RE.test(error) || UNAVAILABLE_RE.test(error) || evidenceErrorRetryable(row) ||
    row.withdrawal?.write_outcome === "unknown";
}

type ReadReview = (url: string, id: number) => Obj;

const readReview: ReadReview = (url, id) => {
  const [repo, number] = parsePrUrl(url);
  const result = runGh(["api", "--method", "GET", `repos/${repo}/pulls/${number}/reviews/${id}`]);
  if (result === "timeout") throw new GhTimeout("gh pr view timed out reading withdrawal");
  if (result.returncode) throw new ReviewCtlError(result.stderr.trim() || "cannot read withdrawal review");
  const review = JSON.parse(result.stdout);
  if (!isObj(review)) throw new ReviewCtlError("invalid withdrawal review");
  return review;
};

/** A crash can leave the pre-write receipt behind. An exact read distinguishes a dismissal from a still-standing review. */
function reconcileWithdrawal(row: Obj, read: ReadReview): boolean {
  const w = row.withdrawal, cr = row.change_request;
  if (!isInt(w.review_id) || w.review_id < 1 || !isSha(w.head_sha) || !isSha(w.base_sha) ||
      w.review_url !== `${row.url}#pullrequestreview-${w.review_id}` ||
      cr?.review_url !== w.review_url || cr.review_id !== w.review_id ||
      cr.head_sha !== w.head_sha || cr.base_sha !== w.base_sha ||
      cr.write_outcome !== "confirmed" || cr.verification !== "confirmed") return false;
  const review = read(row.url, w.review_id);
  if (review.id !== w.review_id || review.html_url !== w.review_url || review.commit_id !== w.head_sha) return false;
  const at = timestamp();
  if (review.state === "CHANGES_REQUESTED") {
    Object.assign(w, { verification: "write-rejected", write_outcome: "rejected", live_review_state: review.state, verified_at: at });
    return true;
  }
  if (review.state !== "DISMISSED" || !review.node_id) return false;
  Object.assign(w, { verification: "confirmed", write_outcome: "confirmed", response_node_id: review.node_id,
    live_review_state: review.state, verified_at: at });
  Object.assign(cr, { verification: "withdrawn", withdrawn_at: at });
  row.evidence_path = row.evidence_sha256 = null;
  return true;
}

export interface Outage {
  error: string;
  last_probe_ms: number;
}

export const OUTAGE_PROBE_MS = 60 * 1000;

export const outageProbeDue = (outage: Outage | null, nowMs: number): boolean =>
  !outage || nowMs - outage.last_probe_ms >= OUTAGE_PROBE_MS;

/** Volatile parts (timestamps, versions, addresses) must not make the same outage look new. */
export const outageKey = (error: string): string => error.replace(/\d+/g, "#").replace(/\s+/g, " ").trim();

/** Monitor-only outage gate: one SYNC_UNAVAILABLE per distinct outage, GitHub probes throttled while it lasts. */
export function monitorWithOutage(
  outage: Outage | null,
  nowMs: number,
  sync: () => Event[],
): { events: Event[]; outage: Outage | null } {
  if (!outageProbeDue(outage, nowMs)) return { events: [], outage };
  const events = sync();
  const down = events.find((e) => e.event === "SYNC_UNAVAILABLE");
  if (!down) return { events, outage: null };
  const next = { error: String(down.error), last_probe_ms: nowMs };
  return { events: outage && outageKey(outage.error) === outageKey(next.error) ? events.filter((e) => e !== down) : events, outage: next };
}

export const isMergeReady = (live: Obj): boolean =>
  live.mergeable === "MERGEABLE" && live.mergeStateStatus === "CLEAN" && live.reviewDecision === "APPROVED" && isBlank(live.isDraft);

/** Rows a full sync views. PR-specific errors resume only via --url. */
export const syncable = (r: Obj): boolean => ACTIVE_STATUSES.has(r.status) && (r.status !== "error" || syncRetriesError(r));

export function syncRows(
  rows: Obj[],
  selectedUrl: string | null,
  viewer: Viewer = (u) => ghView(u),
  opts: { now?: Micros; root?: string; readReview?: ReadReview } = {},
): Event[] {
  const events: Event[] = [];
  const targets = selectedUrl
    ? [findRow(rows, selectedUrl)]
    : rows.filter(syncable);
  let stalled = 0;
  for (const [i, row] of targets.entries()) {
    if (stalled >= 2) {
      events.push({ event: "SYNC_ABORTED", reason: "GitHub stalled", skipped: targets.length - i });
      break;
    }
    try {
      let live: Obj;
      try {
        live = viewer(row.url);
      } catch (e) {
        if (!(e instanceof GhTimeout)) throw e;
        live = viewer(row.url);
      }
      stalled = 0;
      delete row.repo_unresolved_repeated;
      if (live.state === "OPEN" && row.withdrawal?.write_outcome === "unknown") {
        validateLive(row, live);
        if (!reconcileWithdrawal(row, opts.readReview ?? readReview)) {
          row.status = "error";
          row.last_error = "guarded review withdrawal outcome is unknown: exact review not verified";
          events.push({ event: "SYNC_FAILED", url: row.url, error: row.last_error });
          continue;
        }
      }
      events.push(...applyLive(row, live, opts));
    } catch (e) {
      // Transient stall: keep the last known status; gate/approve re-fetch live state anyway.
      if (e instanceof GhTimeout) {
        stalled++;
        row.last_error = e.message;
        events.push({ event: "SYNC_DEFERRED", url: row.url, error: e.message });
        continue;
      }
      const message = syncError(e);
      if (message === null) throw e;
      if (!REPO_UNRESOLVED_RE.test(message) && UNAVAILABLE_RE.test(message)) {
        events.push({ event: "SYNC_UNAVAILABLE", error: message, skipped: targets.length - i });
        break;
      }
      const repeated = row.status === "error" && row.last_error === message;
      row.last_error = message;
      row.status = "error";
      if (!repeated || selectedUrl) events.push({ event: "SYNC_FAILED", url: row.url, error: message });
      if (REPO_UNRESOLVED_RE.test(message)) {
        if (repeated) row.repo_unresolved_repeated = true;
        continue;
      }
      if (row.withdrawal?.write_outcome === "unknown") continue;
      events.push({ event: "SYNC_HALTED", url: row.url, skipped: targets.length - i - 1 });
      break;
    }
  }
  return events;
}

type Outcome = { live: Obj } | { error: unknown };

/**
 * Full-ledger sync split so GitHub is fetched without the ledger lock (call on an unlocked read);
 * the returned apply replays those fetches under the lock on a fresh read.
 */
export function prefetchSync(rows: Obj[], viewer: Viewer = (u) => ghView(u), read: ReadReview = readReview): (fresh: Obj[]) => Event[] {
  const before = new Map(rows.map((r) => [r.url as string, stableStringify(r)]));
  const outcomes = new Map<string, Outcome[]>();
  // Replay the read under the lock, including failures, without a second GitHub request.
  const reviews = new Map<string, Outcome>();
  const cachedReview: ReadReview = (url, id) => {
    if (!reviews.has(url)) {
      try { reviews.set(url, { live: read(url, id) }); }
      catch (error) { reviews.set(url, { error }); }
    }
    const result = reviews.get(url)!;
    if ("error" in result) throw result.error;
    return result.live;
  };
  syncRows(structuredClone(rows), null, (url) => {
    const log = outcomes.get(url) ?? [];
    outcomes.set(url, log);
    try {
      const live = viewer(url);
      log.push({ live });
      return live;
    } catch (error) {
      log.push({ error });
      throw error;
    }
  }, { readReview: cachedReview });
  return (fresh) => {
    // Rows another writer changed during the fetch keep their state until the next pass.
    const same = fresh.filter((r) => outcomes.has(r.url) && before.get(r.url) === stableStringify(r));
    return syncRows(same, null, (url) => {
      const next = outcomes.get(url)?.shift();
      if (!next) throw new GhTimeout(`no prefetched live state: ${url}`);
      if ("error" in next) throw next.error;
      return next.live;
    }, { readReview: cachedReview });
  };
}

export function resolveArtifactPath(raw: string, root = ROOT): [string, string] {
  const resolved = resolveReal(isAbsolute(raw) ? raw : join(root, raw));
  const rel = within(root, resolved);
  if (rel === null) throw new ReviewCtlError(`evidence artifact must be inside the workspace: write it under ${join(root, "review-artifacts")}`);
  return [resolved, rel];
}

export const printJson = (value: unknown): void => {
  process.stdout.write(stableStringify(value) + "\n");
};
