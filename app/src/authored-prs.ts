#!/usr/bin/env bun
import { approvalGated } from "../../packages/core/src/review-gate.ts";
import { isHumanActor } from "../../packages/core/src/review-request.ts";
import { approvalGatedChecks } from "./reviewctl/core.ts";
// Sync the authenticated user's own open PRs into the authored_prs table (separate from the review ledger).
import { requireRecommendation } from "./lib/recommend.ts";
import { gate } from "./escalation.ts";
import * as store from "./lib/store.ts";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { localConfig, org } from "./lib/org.ts";
import { exec } from "./lib/util.ts";
import type { Queue } from "./queue.ts";
import { FOLLOW_UP_MS } from "./lib/follow-up.ts";

export const AUTHORED_LEDGER = join(resolve(import.meta.dir, "../.."), "authored_prs");
const PR_FIELDS = `
  url number title body isDraft createdAt updatedAt headRefOid baseRefOid state changedFiles baseRefName headRefName
  author { login }
  repository { nameWithOwner defaultBranchRef { name } }
  mergeable mergeStateStatus reviewDecision
  autoMergeRequest { enabledAt }
  reviewRequests(first: 30) { nodes { requestedReviewer { __typename ... on User { login } ... on Team { slug } ... on Bot { login } } } }
  latestReviews(first: 30) { nodes { state submittedAt comments { totalCount } authorCanPushToRepository author { __typename login } } }
  comments(last: 20) { nodes { createdAt author { __typename login } } }
  commits(last: 1) { nodes { commit { statusCheckRollup { state contexts(first: 100) { totalCount nodes { __typename ... on CheckRun { name status conclusion } ... on StatusContext { context state } } } } } } }`;
const QUERY = `
query($q: String!, $cursor: String) {
  search(query: $q, type: ISSUE, first: 10, after: $cursor) {
    nodes { ... on PullRequest { ${PR_FIELDS} } }
    pageInfo { hasNextPage endCursor }
  }
}`;
const ONE = `
query($owner: String!, $repo: String!, $n: Int!) {
  repository(owner: $owner, name: $repo) { pullRequest(number: $n) { ${PR_FIELDS} } }
}`;

// Fine-grained reason; the board groups it into GitHub-style review states.
export { ball, classify, type AuthoredStatus, type Reason, type Review, type Reviewers } from "../../packages/core/src/authored.ts";
import { ball, classify, type AuthoredStatus, type Reason, type Review, type Reviewers } from "../../packages/core/src/authored.ts";
export interface AuthoredRow {
  url: string;
  repository: string;
  pr_number: number;
  title: string;
  author: string;
  status: AuthoredStatus;
  reason: Reason;
  pending_reviewers: string[];
  responded_reviewers: string[];
  auto_merge: boolean;
  changed_files?: number;
  head_sha: string;
  base_ref?: string;
  head_ref?: string;
  default_branch?: string;
  mergeable: string;
  merge_state: string;
  review_decision: string | null;
  checks: string | null;
  created_at: string;
  updated_at: string;
  synced_at: string;
  /** Draft only: Definition of Ready items still unmet; empty means a worker may judge it complete and mark it ready. */
  dor?: string[];
  /** Latest comment or review by a human other than the author; one newer than a park or a dispatched question ends it. */
  commented_at?: string;
  /** Checks held by a deployment protection rule: they run only once someone approves them. */
  awaiting_approval?: string[];
}

/** Definition of Ready for an own draft, checked from the live PR; every item must hold before it leaves draft. */
export const DRAFT_STALE_DAYS = 30;
export function draftUnmet(pr: { title?: string; body?: string | null; changedFiles?: number; mergeable?: string; checks?: string | null; updatedAt?: string }, nowMs = Date.now()): string[] {
  const out: string[] = [];
  // A draft nobody touched for a month may be parked on purpose; that is the author's call, not the worker's.
  if (nowMs - Date.parse(pr.updatedAt ?? "") > DRAFT_STALE_DAYS * 86_400_000) out.push(`untouched for over ${DRAFT_STALE_DAYS} days`);
  if (/\b(?:WIP|DNM|do not merge)\b|\[draft\]/i.test(pr.title ?? "")) out.push("title marks work in progress");
  const body = (pr.body ?? "").replace(/<!--[\s\S]*?-->/g, "").trim();
  if (!body) out.push("description is empty");
  if (/^\s*[-*] \[ \]/m.test(body)) out.push("description has unchecked items");
  if (!pr.changedFiles) out.push("no changed files");
  if (pr.mergeable !== "MERGEABLE") out.push(`not mergeable (${pr.mergeable ?? "unknown"})`);
  if (pr.checks !== "SUCCESS") out.push(`checks not green (${pr.checks ?? "none"})`);
  return out;
}

// Pending (yellow) = currently requested; responded = latest human review whose author is not re-requested.
export function reviewers(n: any): Reviewers {
  const pending = (n.reviewRequests?.nodes ?? [])
    .map((x: any) => x?.requestedReviewer)
    .filter(Boolean)
    .map((r: any) => (r.__typename === "Team" ? `team:${r.slug}` : r.login));
  const self = n.author?.login;
  const responded = (n.latestReviews?.nodes ?? [])
    .filter((r: any) => r?.author && r.author.__typename !== "Bot" && r.author.login !== self && !pending.includes(r.author.login))
    .map((r: any) => ({ login: r.author.login, state: r.state, canPush: !!r.authorCanPushToRepository }));
  return { pending, responded };
}

// Heads whose failing checks the human accepted as unfixable from the PR; a new push re-arms ci_failed.
const ciSuppressPath = (ledger: string) => join(dirname(ledger), "authored_ci_suppressed");
export function readCiSuppressed(path = AUTHORED_LEDGER): Record<string, string> {
  try {
    return store.map(ciSuppressPath(path));
  } catch {
    return {};
  }
}
const FAILED = new Set(["FAILURE", "ERROR"]);
// Approval-gated checks stay red until a reviewer approves, so they never count against the author before review.

/** Rollup state recomputed without approval-gated checks; falls back to GitHub's rollup when contexts are absent. */
export function checksState(rollup: any, gated: string[] = approvalGatedChecks()): string | null {
  const nodes: any[] | undefined = rollup?.contexts?.nodes;
  if (!rollup) return null;
  if (!nodes) return rollup.state ?? null;
  let failed = false;
  let pending = false;
  for (const c of nodes) {
    if (!c || approvalGated(c.name ?? c.context, gated)) continue;
    if (c.__typename === "CheckRun" || "conclusion" in c) {
      if (c.status !== "COMPLETED") pending = true;
      else if (!["SUCCESS", "NEUTRAL", "SKIPPED"].includes(c.conclusion)) failed = true;
    } else if (c.state === "PENDING" || c.state === "EXPECTED") pending = true;
    else if (c.state !== "SUCCESS") failed = true;
  }
  // Contexts past the first page were not read, so only GitHub's own rollup can call the PR green.
  if (!failed && !pending && (rollup.contexts.totalCount ?? 0) > nodes.length) return rollup.state ?? null;
  return failed ? "FAILURE" : pending ? "PENDING" : "SUCCESS";
}

/** Checks a deployment protection rule holds until someone approves the run. */
export const awaitingApproval = (rollup: any, gated: string[] = approvalGatedChecks()): string[] =>
  (rollup?.contexts?.nodes ?? []).filter((c: any) => c?.status === "WAITING" && !approvalGated(c.name, gated)).map((c: any) => c.name);

/** Machine accounts often comment as plain users (acme-bot, acmebot), so the login suffix decides too. */
const humanCommentAt = (n: any): string | undefined =>
  // An approval without inline comments asks for nothing.
  [...(n.comments?.nodes ?? []), ...(n.latestReviews?.nodes ?? []).filter((r: any) => r?.submittedAt && (r.state !== "APPROVED" || r.comments?.totalCount)).map((r: any) => ({ author: r.author, createdAt: r.submittedAt }))]
    .filter((c: any) => c?.author && isHumanActor({ login: c.author.login, type: c.author.__typename }) && !/bot$/i.test(c.author.login) && c.author.login !== n.author?.login)
    .map((c: any) => c.createdAt as string)
    .sort()
    .at(-1);

/** GitHub answers UNKNOWN while it recomputes: the last computed conflict of the same head stands, else the reason flips and drops the park. */
export function keepConflict(n: any, prev?: AuthoredRow): any {
  return n.mergeable === "UNKNOWN" && prev?.mergeable === "CONFLICTING" && prev.head_sha === n.headRefOid ? { ...n, mergeable: "CONFLICTING" } : n;
}

export function toRow(n: any, now: string, suppressed: Record<string, string> = {}): AuthoredRow {
  const rollup = n.commits?.nodes?.[0]?.commit?.statusCheckRollup;
  const checks = checksState(rollup);
  const awaiting = awaitingApproval(rollup);
  const commented = humanCommentAt(n);
  const rv = reviewers(n);
  const ignoreCi = suppressed[n.url] === n.headRefOid && FAILED.has(checks ?? "");
  const reason = classify({ ...n, checks: ignoreCi ? null : checks }, rv);
  return {
    url: n.url,
    repository: n.repository.nameWithOwner,
    pr_number: n.number,
    title: n.title,
    author: n.author?.login ?? "",
    // GitHub asks nobody to approve a held run, so asking is the author's move; a park then waits for the answer.
    status: reason === "waiting_ci" && awaiting.length ? "mine_changes_requested" : ball(reason),
    reason,
    pending_reviewers: rv.pending,
    responded_reviewers: rv.responded.map((r) => `${r.login}:${r.state}${r.canPush ? "" : ":no-push"}`),
    auto_merge: !!n.autoMergeRequest,
    changed_files: n.changedFiles,
    head_sha: n.headRefOid,
    base_ref: n.baseRefName,
    head_ref: n.headRefName,
    default_branch: n.repository.defaultBranchRef?.name,
    mergeable: n.mergeable,
    merge_state: n.mergeStateStatus,
    review_decision: n.reviewDecision ?? null,
    checks,
    created_at: n.createdAt,
    updated_at: n.updatedAt,
    synced_at: now,
    ...(commented ? { commented_at: commented } : {}),
    ...(awaiting.length ? { awaiting_approval: awaiting } : {}),
    ...(n.isDraft ? { dor: draftUnmet({ ...n, checks }, Date.parse(now)) } : {}),
  };
}

function graphql(args: string[]): any {
  const cmd = ["gh", "api", "graphql", ...args];
  let r = exec(cmd, { timeoutMs: 120_000 });
  for (let i = 0; r.code !== 0 && i < 5 && (r.timedOut || /HTTP 5\d\d|timeout|unexpected end of JSON/i.test(r.stderr)); i++) {
    Bun.sleepSync(2 ** i * 1000);
    r = exec(cmd, { timeoutMs: 120_000 });
  }
  if (r.code !== 0) throw new Error(`gh api graphql failed${r.timedOut ? " (timeout)" : ""}: ${r.stderr.trim()}`);
  return JSON.parse(r.stdout);
}

// A failed page keeps the pages already read; newest first, so a later failure costs the least-active PRs.
export function fetchAll(query: (args: string[]) => any = graphql): { nodes: any[]; error: string | null } {
  const out: any[] = [];
  let cursor: string | null = null;
  for (;;) {
    const args = ["-f", `query=${QUERY}`, "-F", `q=is:pr is:open author:@me archived:false org:${org()} sort:updated-desc`];
    if (cursor) args.push("-F", `cursor=${cursor}`);
    let s: any;
    try {
      s = query(args)?.data?.search;
      if (!s) throw new Error("unexpected GraphQL response");
    } catch (e) {
      if (!out.length) throw e;
      return { nodes: out, error: (e as Error).message };
    }
    out.push(...s.nodes.filter((n: any) => n?.url));
    if (!s.pageInfo.hasNextPage) return { nodes: out, error: null };
    cursor = s.pageInfo.endCursor;
  }
}

/** Partial sync: fresh rows win, unread rows keep their last state (merge re-checks live state before acting). */
export function mergePartial(fresh: AuthoredRow[], prev: AuthoredRow[]): AuthoredRow[] {
  const seen = new Set(fresh.map((r) => r.url));
  return [...fresh, ...prev.filter((r) => !seen.has(r.url))].sort((a, b) => a.url.localeCompare(b.url));
}

const PROBE = `query($o: String!) { organization(login: $o) { repositories(first: 1) { nodes { nameWithOwner } } } }`;
/** Search silently returns 0 hits for an org the token lacks SAML access to; trust an empty result only if the org is readable. */
export function assertOrgReadable(res: any): void {
  if (res?.errors?.length) throw new Error(`org not readable: ${res.errors.map((e: any) => e.message).join("; ")}`);
  if (!res?.data?.organization?.repositories?.nodes?.length) throw new Error("org not readable: no repositories visible");
}

export function readAuthored(path = AUTHORED_LEDGER): AuthoredRow[] {
  return store.rows<AuthoredRow>(path);
}

export function writeAuthored(path: string, rows: AuthoredRow[]): void {
  store.setRows(path, rows, (r) => r.url);
}

function sync(path: string): AuthoredRow[] {
  const now = new Date().toISOString();
  const sup = readCiSuppressed(path);
  const { nodes, error } = fetchAll();
  const before = new Map(readAuthored(path).map((r) => [r.url, r]));
  const fresh = nodes.map((n) => toRow(keepConflict(n, before.get(n.url)), now, sup)).sort((a, b) => a.url.localeCompare(b.url));
  if (error) {
    console.error(`warn: authored sync partial (${fresh.length} fresh): ${error}`);
    const rows = mergePartial(fresh, readAuthored(path));
    writeAuthored(path, rows);
    return rows;
  }
  const rows = fresh;
  if (!rows.length) {
    let res: any;
    try {
      res = graphql(["-f", `query=${PROBE}`, "-F", `o=${org()}`]);
    } catch (e) {
      res = { errors: [{ message: (e as Error).message }] };
    }
    assertOrgReadable(res);
  }
  writeAuthored(path, rows);
  return rows;
}

// Heads a worker handed to a human (intent change); the PR waits for the human, not the queue.
const dispatchPath = (ledger: string) => join(dirname(ledger), "authored_dispatched");
export interface Dispatch {
  head: string;
  reason: string;
  at: string;
  options?: string[];
}
export function readDispatched(path = AUTHORED_LEDGER): Record<string, Dispatch> {
  return store.map(dispatchPath(path));
}

// Parked heads wait on others after a decision was carried out; a push, new activity or the follow-up time unparks them.
export interface Park {
  head: string;
  activity: string;
  note: string;
  at: string;
  /** When a worker re-checks what the park waits on; null = a human's Hold, which only a push or activity ends. */
  follow_up_at?: string | null;
  follow_ups?: number;
}
const parkPath = (ledger: string) => join(dirname(ledger), "authored_parked");
export function readParked(path = AUTHORED_LEDGER): Record<string, Park> {
  try {
    return store.map(parkPath(path));
  } catch {
    return {};
  }
}
// Parks recorded before follow-ups existed have no field: a Hold stays a Hold, the rest fall due from when they were set.
const followUpAt = (k: Park): string | null =>
  k.follow_up_at !== undefined ? k.follow_up_at : k.note.startsWith(HOLD) ? null : new Date(Date.parse(k.at) + FOLLOW_UP_MS).toISOString();
const samePark = (row: AuthoredRow, k?: Park): k is Park => k?.head === row.head_sha && k.activity === activityKey(row);
/** What ended a park on an unchanged head (a comment or the follow-up time), or null while it holds or none applies. */
export function parkEnded(row: AuthoredRow, p: Record<string, Park>, now = Date.now()): { by: "comment" | "due"; key: string } | null {
  const k = p[row.url];
  if (!samePark(row, k)) return null;
  if (row.commented_at && row.commented_at > k.at) return { by: "comment", key: row.commented_at };
  const due = followUpAt(k);
  return due && Date.parse(due) <= now ? { by: "due", key: due } : null;
}
export const isParked = (row: AuthoredRow, p: Record<string, Park>, now = Date.now()) => samePark(row, p[row.url]) && !parkEnded(row, p, now);

/** The question asked at this head is still open: a human comment or review after it is new work. */
const asked = (row: AuthoredRow, q?: Dispatch): q is Dispatch => q?.head === row.head_sha && !(row.commented_at && row.commented_at > q.at);
// A conflict is never parked on a human: the worker owns resolving it, so a dispatch does not hold a conflicting PR.
export const isDispatched = (row: AuthoredRow, d: ReturnType<typeof readDispatched>) => row.reason !== "conflicting" && asked(row, d[row.url]);

/** The response is complete once the ball is with the reviewers (or a human took it over). */
export const responded = (row: AuthoredRow, d: ReturnType<typeof readDispatched>, p: Record<string, Park> = {}) =>
  row.status !== "mine_changes_requested" || isDispatched(row, d) || isParked(row, p);

// Activity key: a new push or a new reviewer response is new work; the worker's own comments are not.
export const activityKey = (row: AuthoredRow) => [row.reason, ...row.pending_reviewers, ...row.responded_reviewers].join(",");

export interface AuthoredTarget {
  url: string;
  scope: `authored-${Reason}`;
  head: string;
  updated: string;
  priority: number;
  /** Reviewer responses and my answers: a change jumps the run brakes. */
  trigger: string;
}
/** Own PRs whose ball is with the author; a draft only once it meets the Definition of Ready. */
export const draftReady = (r: AuthoredRow): boolean => r.reason === "draft" && !!r.dor && !r.dor.length;
export function authoredTargets(rows: AuthoredRow[], d: ReturnType<typeof readDispatched>, dec: Decisions = {}, p: Record<string, Park> = {}): AuthoredTarget[] {
  return rows
    .filter((r) => r.status === "mine_changes_requested" && (r.reason !== "draft" || draftReady(r)) && !isDispatched(r, d) && !isParked(r, p))
    .map((r) => {
      const q = d[r.url];
      const ended = parkEnded(r, p) ?? (q?.head === r.head_sha && !asked(r, q) ? { by: "comment" as const, key: r.commented_at! } : null);
      const answered = dec[r.url]?.at ?? "";
      return {
        url: r.url,
        scope: `authored-${r.reason}` as const,
        head: r.head_sha,
        // An ended park or question is new input on an unchanged PR; without it in the key the queue sees the job it already finished.
        updated: [activityKey(r), answered, ...(ended ? [`${ended.by}:${ended.key}`] : [])].join("|"),
        priority: 60,
        trigger: [r.responded_reviewers.join(","), answered, ...(ended?.by === "comment" ? [ended.key] : [])].join("|"),
      };
    });
}

// Human answers to dispatched questions; an answer at the current head re-queues the worker with it.
export interface Decision {
  head: string;
  question: string;
  choice: string;
  at: string;
  by?: "human" | "auto";
}
export type Decisions = Record<string, Decision>;
export const HOLD = "Hold";
export const CLOSE = "Close PR";
export const RETRY = "Retry";
const decisionPath = (ledger: string) => join(dirname(ledger), "authored_decision_state");
export function readDecisions(path = AUTHORED_LEDGER): Decisions {
  try {
    return store.map(decisionPath(path));
  } catch {
    return {};
  }
}
// Append-only answer history; the auto-decider learns from the human rows.
export const historyPath = (ledger: string) => join(dirname(ledger), "authored_decisions");
export interface HistoryEntry extends Decision {
  url: string;
  options: string[];
}
export function readHistory(path = AUTHORED_LEDGER): HistoryEntry[] {
  try {
    return store.rows<HistoryEntry>(historyPath(path));
  } catch {
    return [];
  }
}
function writeMap(file: string, body: Record<string, unknown>): void {
  store.setMap(file, body);
}

export interface PendingDecision {
  url: string;
  repository: string;
  pr_number: number;
  title: string;
  reason: Reason;
  head: string;
  question: string;
  options: string[];
  asked_at: string;
  held: boolean;
}
/** Dispatched heads still waiting for the human; held ones stay listed but sort last. */
export function pendingDecisions(rows: AuthoredRow[], d: Record<string, Dispatch>, dec: Decisions): PendingDecision[] {
  return rows
    .filter((r) => r.status === "mine_changes_requested" && r.reason !== "draft" && isDispatched(r, d))
    .map((r) => {
      const q = d[r.url];
      const a = dec[r.url];
      const answered = a?.head === r.head_sha && a.at >= q.at;
      return { r, q, answered, held: answered && a.choice === HOLD };
    })
    .filter((x) => !x.answered || x.held)
    .map(({ r, q, held }) => ({
      url: r.url,
      repository: r.repository,
      pr_number: r.pr_number,
      title: r.title,
      reason: r.reason,
      head: r.head_sha,
      question: q.reason,
      options: [...new Set([...(q.options ?? []), RETRY, CLOSE, HOLD])],
      asked_at: q.at,
      held,
    }))
    .sort((a, b) => Number(a.held) - Number(b.held) || a.asked_at.localeCompare(b.asked_at));
}

/** Record an answer; HOLD parks the head, any other choice releases it so the queue picks it up again. */
export function decide(path: string, url: string, head: string, choice: string, custom = false, by: "human" | "auto" = "human"): Decision {
  const d = readDispatched(path);
  const q = d[url];
  if (!q || q.head !== head) throw new Error("question is stale (new push or not dispatched)");
  const allowed = [...(q.options ?? []), RETRY, CLOSE, HOLD];
  choice = choice.trim();
  if (custom ? !choice || choice.length > 2000 : !allowed.includes(choice)) throw new Error(`invalid choice: ${choice.slice(0, 80)}`);
  const dec = readDecisions(path);
  const a: Decision = { head, question: q.reason, choice, at: new Date().toISOString(), by };
  dec[url] = a;
  writeMap(decisionPath(path), dec);
  store.append(historyPath(path), { ...a, url, options: allowed });
  delete d[url];
  writeMap(dispatchPath(path), d);
  // Hold means "wait on others at this head": park it so it leaves the decide tab and comes back on a push or review.
  if (choice === HOLD) park(path, url, `${HOLD}: ${q.reason}`, true);
  return a;
}

/** Re-fetch one PR, store it, and exit 0 only when the ball left the author. */
// strict=false is the pre-agent check: a dispatched PR still needs the agent when its human answer arrives.
function check(path: string, url: string, strict = true): number {
  const m = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)$/.exec(url);
  if (!m) throw new Error(`invalid PR URL: ${url}`);
  const live = JSON.parse(gh(["api", "graphql", "-f", `query=${ONE}`, "-F", `owner=${m[1]}`, "-F", `repo=${m[2]}`, "-F", `n=${m[3]}`])).data.repository.pullRequest;
  const all = readAuthored(path);
  const rows = all.filter((r) => r.url !== url);
  if (live.state !== "OPEN") {
    writeAuthored(path, rows);
    console.log(`done\t${url}\t${live.state}`);
    return 0;
  }
  const row = toRow(keepConflict(live, all.find((r) => r.url === url)), new Date().toISOString(), readCiSuppressed(path));
  writeAuthored(path, [...rows, row].sort((a, b) => a.url.localeCompare(b.url)));
  // GitHub is still computing mergeability; a reason derived from it is not a verdict yet.
  const ok = live.mergeable !== "UNKNOWN" && (strict ? responded(row, readDispatched(path), readParked(path)) : row.status !== "mine_changes_requested");
  console.log(`${ok ? "done" : "still-mine"}\t${url}\t${row.status}\t${row.reason}`);
  return ok ? 0 : 1;
}

function suppressCi(path: string, url: string): void {
  const row = readAuthored(path).find((r) => r.url === url);
  if (!row) throw new Error(`not in authored list: ${url}`);
  if (!FAILED.has(row.checks ?? "")) throw new Error(`checks are not failing: ${row.checks}`);
  const s = readCiSuppressed(path);
  s[url] = row.head_sha;
  writeMap(ciSuppressPath(path), s);
  console.log(`ci-suppressed\t${url}\t${row.head_sha}`);
}

/** Hand the ball to others at this head without a question; clears any open question for the PR. Repeating it on unchanged activity backs off. */
export function park(path: string, url: string, note: string, hold = false): Park {
  const row = readAuthored(path).find((r) => r.url === url);
  if (!row) throw new Error(`not in authored list: ${url}`);
  if (!note.trim()) throw new Error("--note is required");
  const p = readParked(path);
  const now = Date.now();
  const n = samePark(row, p[url]) && parkEnded(row, p, now)?.by === "due" ? (p[url]!.follow_ups ?? 0) + 1 : samePark(row, p[url]) ? (p[url]!.follow_ups ?? 0) : 0;
  p[url] = {
    head: row.head_sha,
    activity: activityKey(row),
    note: note.trim().slice(0, 500),
    at: new Date(now).toISOString(),
    follow_up_at: hold ? null : new Date(now + FOLLOW_UP_MS * 2 ** Math.min(n, 4)).toISOString(),
    follow_ups: n,
  };
  writeMap(parkPath(path), p);
  const d = readDispatched(path);
  if (d[url]) {
    delete d[url];
    writeMap(dispatchPath(path), d);
  }
  return p[url]!;
}

function dispatch(path: string, url: string, reason: string, options: string[]): void {
  const row = readAuthored(path).find((r) => r.url === url);
  if (!row) throw new Error(`not in authored list: ${url}`);
  const d = readDispatched(path);
  d[url] = { head: row.head_sha, reason, at: new Date().toISOString(), ...(options.length ? { options } : {}) };
  writeMap(dispatchPath(path), d);
  console.log(`dispatched\t${url}`);
}

/** Exhausted responders never reach a human by themselves; hand each stuck head over as a new question. */
export function escalateStuck(path: string, q: Queue): string[] {
  const d = readDispatched(path);
  const p = readParked(path);
  const out: string[] = [];
  for (const r of readAuthored(path)) {
    const j = q[r.url];
    if (j?.kind !== "authored" || j.state !== "exhausted" || j.head !== r.head_sha) continue;
    if (r.status !== "mine_changes_requested" || r.reason === "draft" || asked(r, d[r.url]) || isParked(r, p)) continue;
    dispatch(path, r.url, `自動対応を${j.attempts}回試しましたが ${r.reason} が解消しません。どうしますか？`, ["手元で対応する"]);
    out.push(r.url);
  }
  return out;
}

const VIEW = `
query($owner: String!, $repo: String!, $n: Int!) {
  viewer { login }
  repository(owner: $owner, name: $repo) {
    viewerDefaultMergeMethod
    pullRequest(number: $n) { ${PR_FIELDS} }
  }
}`;
const METHOD: Record<string, string> = { MERGE: "--merge", SQUASH: "--squash", REBASE: "--rebase" };

export type MergeCheck = { ok: true; method: string; now: boolean; admin?: boolean } | { ok: true; close: true } | { ok: false; reason: string };
// Enable auto-merge only on the user's own open, non-draft PR at the exact head recorded in the list.
export function mergeCheck(row: AuthoredRow, live: any, viewer: string, defaultMethod: string, adminAfterHours?: number, nowMs = Date.now()): MergeCheck {
  if (!live || live.state !== "OPEN") return { ok: false, reason: `not open (${live?.state ?? "missing"})` };
  if (live.author?.login !== viewer) return { ok: false, reason: "not authored by viewer" };
  if (live.headRefOid !== row.head_sha) return { ok: false, reason: "head changed since sync" };
  if (live.isDraft) return { ok: false, reason: "draft" };
  // An empty diff (e.g. base already absorbed the change) has nothing left to merge.
  if (live.changedFiles === 0) return { ok: true, close: true };
  if (adminEligible(live, adminAfterHours, nowMs)) {
    const method = METHOD[defaultMethod];
    if (method) return { ok: true, method, now: true, admin: true };
  }
  return landPlan(live, defaultMethod);
}

/**
 * An own PR left waiting only on a required review: mergeable, green CI, review required, untouched for adminAfterHours.
 * Opt-in via authored_admin_merge_after_hours; lands with --admin (bypassing branch protection).
 */
export function adminEligible(
  pr: { mergeable?: string; mergeStateStatus?: string; merge_state?: string; reviewDecision?: string | null; review_decision?: string | null; updatedAt?: string; updated_at?: string; checks?: string | null; commits?: any },
  adminAfterHours: number | undefined,
  nowMs = Date.now(),
): boolean {
  if (!adminAfterHours || adminAfterHours <= 0) return false;
  const state = pr.mergeStateStatus ?? pr.merge_state;
  const decision = pr.reviewDecision ?? pr.review_decision;
  const checks = pr.checks ?? checksState(pr.commits?.nodes?.[0]?.commit?.statusCheckRollup);
  const updated = Date.parse(pr.updatedAt ?? pr.updated_at ?? "");
  return pr.mergeable === "MERGEABLE" && state === "BLOCKED" && decision === "REVIEW_REQUIRED" && checks === "SUCCESS"
    && Number.isFinite(updated) && nowMs - updated >= adminAfterHours * 3_600_000;
}

/** Merge now when ready, otherwise enable GitHub auto-merge; shared by own PRs and PRs this ledger approved. */
export function landPlan(live: any, defaultMethod: string): MergeCheck {
  // Ready PRs merge directly so repos without auto-merge (or a stuck auto-merge) still land.
  const now = live.mergeable === "MERGEABLE" && ["CLEAN", "HAS_HOOKS"].includes(live.mergeStateStatus);
  if (live.autoMergeRequest && !now) return { ok: false, reason: "auto-merge already enabled" };
  const method = METHOD[defaultMethod];
  if (!method) return { ok: false, reason: `unknown merge method ${defaultMethod}` };
  return { ok: true, method, now };
}

/** The PR, the viewer and the repository's default merge method, as landPlan needs them. */
export function mergeView(repository: string, number: number, run: (args: string[]) => string = gh): { live: any; viewer: string; defaultMethod: string } {
  const [owner, repo] = repository.split("/");
  const d = JSON.parse(run(["api", "graphql", "-f", `query=${VIEW}`, "-F", `owner=${owner}`, "-F", `repo=${repo}`, "-F", `n=${number}`])).data;
  return { live: d.repository.pullRequest, viewer: d.viewer.login, defaultMethod: d.repository.viewerDefaultMergeMethod };
}

/** Leaves draft only after re-checking the Definition of Ready on the live PR; workers never call `gh pr ready` themselves. */
export function markReady(url: string, run: (args: string[]) => string = gh, write = run): number {
  const m = url.match(/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/);
  if (!m) throw new Error(`not a pull request URL: ${url}`);
  const { live, viewer } = mergeView(m[1]!, Number(m[2]), run);
  if (!live || live.state !== "OPEN" || live.author?.login !== viewer || !live.isDraft) {
    console.log(`not-ready\t${url}\tnot an open draft authored by ${viewer}`);
    return 1;
  }
  const unmet = draftUnmet({ ...live, checks: checksState(live.commits?.nodes?.[0]?.commit?.statusCheckRollup) });
  if (unmet.length) {
    console.log(`not-ready\t${url}\t${unmet.join("; ")}`);
    return 1;
  }
  write(["pr", "ready", url]);
  console.log(`ready\t${url}`);
  return 0;
}

/** gh pr merge pinned to head: now, or --auto; merge-queue branches reject an explicit strategy, so enqueue there. */
export function land(url: string, head: string, method: string, now: boolean, run: (args: string[]) => string = gh, admin = false): void {
  try {
    run(["pr", "merge", url, ...(admin ? ["--admin"] : now ? [] : ["--auto"]), method, "--match-head-commit", head]);
  } catch (e) {
    if (!now || !/merge queue/i.test((e as Error).message)) throw e;
    const id = run(["pr", "view", url, "--json", "id", "-q", ".id"]).trim();
    run(["api", "graphql", "-f", "query=mutation($id: ID!, $sha: GitObjectID!) { enqueuePullRequest(input: { pullRequestId: $id, expectedHeadOid: $sha }) { clientMutationId } }", "-F", `id=${id}`, "-F", `sha=${head}`]);
  }
}

import { stackDecision, stackOf } from "../../packages/core/src/review-gate.ts";
export { stackOf } from "../../packages/core/src/review-gate.ts";
export type StackPlan = { kind: "single" } | { kind: "stack"; top: AuthoredRow; members: AuthoredRow[] } | { kind: "skip"; reason: string };
// Stacked PRs land only together: act on the top member once every member is ready, never one by one.
export function stackPlan(row: AuthoredRow, all: AuthoredRow[]): StackPlan {
  if (!row.base_ref || !row.default_branch) return { kind: "skip", reason: "base ref unknown (run sync)" };
  const chain = stackOf(row, all);
  const top = chain[chain.length - 1]!;
  const branching = all.some((r) => r.repository === row.repository && chain.some((c) => r.base_ref === c.head_ref) && !chain.includes(r));
  const kind = stackDecision({
    baseKnown: true,
    single: chain.length === 1 && row.base_ref === row.default_branch,
    branching,
    rootOnDefault: chain[0]!.base_ref === row.default_branch,
    isTop: row === top,
    members: chain.map((r) => (r.reason === "mergeable" ? "go" : "wait")),
  });
  if (kind === "single") return { kind };
  if (kind === "stack") return { kind, top, members: chain };
  if (branching) return { kind: "skip", reason: "stack branches (not linear)" };
  if (chain[0]!.base_ref !== row.default_branch) return { kind: "skip", reason: `stack root targets ${chain[0]!.base_ref}, not ${row.default_branch}` };
  if (row !== top) return { kind: "skip", reason: `stacked: merged together with ${top.url}` };
  const notReady = chain.filter((r) => r.reason !== "mergeable");
  return { kind: "skip", reason: `stack not ready: ${notReady.map((r) => `#${r.pr_number}:${r.reason}`).join(",")}` };
}

// Heads whose enable attempt failed (e.g. auto-merge disallowed); retried only after a new push.
const failedPath = (ledger: string) => join(dirname(ledger), "authored_auto_merge_failed");
function readFailed(ledger: string): Record<string, string> {
  return store.map(failedPath(ledger));
}

/** The default token may be read-only; writes on own PRs use the app configured for them. */
const ghWrite = (args: string[]): string => {
  const app = localConfig().authored_auto_merge_app;
  return gh(args, typeof app === "string" && app ? { ...process.env, GHTKN_APP: app } : undefined);
};
function gh(args: string[], env?: Record<string, string | undefined>): string {
  let r = exec(["gh", ...args], { timeoutMs: 120_000, env });
  for (let i = 0; args[0] === "api" && r.code !== 0 && i < 3 && (r.timedOut || /HTTP 5\d\d|timeout/i.test(r.stderr)); i++) {
    Bun.sleepSync(2 ** i * 1000);
    r = exec(["gh", ...args], { timeoutMs: 120_000, env });
  }
  if (r.code !== 0) throw new Error(`gh ${args[0]} failed${r.timedOut ? " (timeout)" : ""}: ${r.stderr.split("\n").filter((l) => !/WRN|(?:ipg|vpng)_check|agent-guard/.test(l)).join(" ").trim()}`);
  return r.stdout;
}

function merge(path: string, urls: string[], yes: boolean): number {
  const all = readAuthored(path);
  const failedHeads = readFailed(path);
  const after = Number(localConfig().authored_admin_merge_after_hours) || undefined;
  const targets = urls.length
    ? urls.map((u) => all.find((r) => r.url === u) ?? ({ url: u } as AuthoredRow))
    : all.filter((r) => r.reason === "mergeable" || (r.reason !== "draft" && (r.changed_files === 0 || adminEligible(r, after) || (!r.auto_merge && failedHeads[r.url] !== r.head_sha))));
  // Any stacked target is resolved to its top member so the stack is evaluated once.
  const queue: AuthoredRow[] = [];
  for (const r of targets) {
    const top = r.head_sha ? stackOf(r, all).at(-1)! : r;
    const pick = top !== r && all.includes(r) && r.base_ref && r.default_branch ? top : r;
    if (!queue.includes(pick)) queue.push(pick);
  }
  let failed = 0;
  for (const row of queue) {
    if (!row.head_sha) {
      console.log(`skip\t${row.url}\tnot in authored list (run sync)`);
      failed++;
      continue;
    }
    const plan = stackPlan(row, all);
    if (plan.kind === "skip") {
      console.log(`skip\t${row.url}\t${plan.reason}`);
      continue;
    }
    let v: ReturnType<typeof mergeView>;
    try {
      v = mergeView(row.repository, row.pr_number);
    } catch (e) {
      console.log(`skip\t${row.url}\t${(e as Error).message}`);
      failed++;
      continue;
    }
    const c = mergeCheck(row, v.live, v.viewer, v.defaultMethod, plan.kind === "single" ? after : undefined);
    if (!c.ok) {
      console.log(`skip\t${row.url}\t${c.reason}`);
      failed++;
      continue;
    }
    if (plan.kind === "stack") {
      if ("close" in c) {
        console.log(`skip\t${row.url}\tstacked PR with empty diff`);
        continue;
      }
      const nums = plan.members.map((m) => `#${m.pr_number}`).join(",");
      if (!yes) {
        console.log(`would-merge-stack\t${row.url}\t${c.method}\t${nums}`);
        continue;
      }
      try {
        // gh stack merge: atomic all-or-nothing merge of every member up to the top PR.
        const r = exec(["gh", "stack", "merge", String(row.pr_number), "--yes", c.method], {
          timeoutMs: 600_000,
          env: { ...process.env, GH_REPO: row.repository },
        });
        if (r.code !== 0) throw new Error(`gh stack merge failed: ${r.stderr.split("\n").filter((l) => !/WRN|(?:ipg|vpng)_check|agent-guard/.test(l)).join(" ").trim()}`);
        console.log(`merged-stack\t${row.url}\t${c.method}\t${nums}`);
      } catch (e) {
        console.log(`fail\t${row.url}\t${(e as Error).message}`);
        failed++;
      }
      continue;
    }
    if ("close" in c) {
      if (!yes) {
        console.log(`would-close\t${row.url}\tempty diff\t${row.title}`);
        continue;
      }
      try {
        gh(["pr", "close", row.url, "--comment", "base との差分が無くなったため close します"]);
        console.log(`closed\t${row.url}\tempty diff`);
      } catch (e) {
        console.log(`fail\t${row.url}\t${(e as Error).message}`);
        failed++;
      }
      continue;
    }
    if (!yes) {
      console.log(`${c.admin ? "would-admin-merge" : c.now ? "would-merge" : "would-enable"}\t${row.url}\t${c.method}\t${row.title}`);
      continue;
    }
    try {
      land(row.url, row.head_sha, c.method, c.now, gh, c.admin);
      console.log(`${c.admin ? "admin-merged" : c.now ? "merged" : "auto-merge"}\t${row.url}\t${c.method}`);
    } catch (e) {
      console.log(`fail\t${row.url}\t${(e as Error).message}`);
      if (!c.now) failedHeads[row.url] = row.head_sha;
      failed++;
    }
  }
  if (yes) {
    store.setMap(failedPath(path), failedHeads);
  }
  return failed ? 1 : 0;
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      ledger: { type: "string", default: AUTHORED_LEDGER },
      all: { type: "boolean", default: false },
      yes: { type: "boolean", default: false },
      reason: { type: "string" },
      option: { type: "string", multiple: true },
      note: { type: "string" },
      "no-recommend": { type: "string" },
      kind: { type: "string" },
      "monthly-usd": { type: "string" },
      "plan-search": { type: "string" },
    },
  });
  const cmd = positionals[0] ?? "list";
  if (!["sync", "list", "merge", "check", "precheck", "dispatch", "decision", "suppress-ci", "park", "parked", "ready", "dor"].includes(cmd) || (["check", "precheck", "dispatch", "decision", "suppress-ci", "park", "parked", "ready", "dor"].includes(cmd) && !positionals[1]) || (cmd === "dispatch" && !values.reason)) {
    console.error("usage: authored-prs.ts [--ledger PATH] {sync|list [--all]|merge [--yes] [URL...]|check URL|dispatch URL --reason TEXT [--option TEXT]... [--no-recommend WHY] --kind cost|irreversible|policy|auth|others --plan-search ID [--monthly-usd N]|decision URL|suppress-ci URL|park URL --note TEXT|parked URL|dor URL|ready URL}");
    process.exit(2);
  }
  if (cmd === "ready") process.exit(markReady(positionals[1]!, (a) => gh(a), ghWrite));
  if (cmd === "dor") {
    const r = readAuthored(values.ledger!).find((x) => x.url === positionals[1]);
    console.log(r?.dor ? (r.dor.length ? r.dor.join("\n") : "ready") : "not a draft");
    process.exit(0);
  }
  if (cmd === "check") process.exit(check(values.ledger!, positionals[1]));
  if (cmd === "precheck") process.exit(check(values.ledger!, positionals[1], false));
  if (cmd === "suppress-ci") process.exit((suppressCi(values.ledger!, positionals[1]), 0));
  if (cmd === "park") process.exit((park(values.ledger!, positionals[1], values.note ?? ""), console.log(`parked\t${positionals[1]}`), 0));
  if (cmd === "parked") {
    const k = readParked(values.ledger!)[positionals[1]!];
    if (k) console.log(`note\t${k.note}\nhead\t${k.head}\nat\t${k.at}\nfollow_up_at\t${followUpAt(k) ?? "none"}`);
    process.exit(k ? 0 : 1);
  }
  if (cmd === "dispatch") requireRecommendation(values.option ?? [], values["no-recommend"]);
  if (cmd === "dispatch") process.exit((dispatch(values.ledger!, positionals[1], gate(positionals[1], values.reason!, { kind: values.kind, monthlyUsd: values["monthly-usd"], planSearch: values["plan-search"] }), values.option ?? []), 0));
  if (cmd === "decision") {
    // No answer is the usual case, not a failure: a silent exit 1 made workers give up as if the command were broken.
    const a = readDecisions(values.ledger!)[positionals[1]];
    console.log(a ? `question\t${a.question}\nchoice\t${a.choice}\nhead\t${a.head}\nat\t${a.at}` : `none\t${positionals[1]}\tno human decision recorded; continue`);
    process.exit(0);
  }
  if (cmd === "merge") process.exit(merge(values.ledger!, positionals.slice(1), values.yes!));
  const rows = cmd === "sync" ? sync(values.ledger!) : readAuthored(values.ledger!);
  for (const r of rows.filter((r) => values.all || r.reason === "mergeable")) console.log(`${r.reason}\t${r.url}\t${r.title}`);
}
