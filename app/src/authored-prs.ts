#!/usr/bin/env bun
import { approvalGated } from "../../packages/core/src/review-gate.ts";
import { isHumanActor } from "../../packages/core/src/review-request.ts";
import { approvalGatedChecks } from "./reviewctl/core.ts";
// Sync the authenticated user's own open PRs into the authored_prs table (separate from the review ledger).
import { requireRecommendation } from "./lib/recommend.ts";
import { gate, refuseAfterHandOff, type Gate } from "./escalation.ts";
import * as store from "./lib/store.ts";
import { STATE_ROOT } from "./lib/paths.ts";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { localConfig, org } from "./lib/org.ts";
import { exec, pidAlive } from "./lib/util.ts";
import { FOLLOW_UP_MS } from "./lib/follow-up.ts";

export const AUTHORED_LEDGER = join(STATE_ROOT, "authored_prs");
const PR_FIELDS = `
  url number title isDraft createdAt updatedAt headRefOid baseRefOid state changedFiles baseRefName headRefName
  author { login }
  repository { nameWithOwner autoMergeAllowed viewerPermission defaultBranchRef { name } }
  mergeable mergeStateStatus reviewDecision
  autoMergeRequest { enabledAt }
  reviewThreads(first: 100) { nodes { id isResolved } pageInfo { hasNextPage endCursor } }
  reviewRequests(first: 30) { nodes { requestedReviewer { __typename ... on User { login } ... on Team { slug } ... on Bot { login } } } }
  latestReviews(first: 100) { nodes { id url commit { oid } state submittedAt body comments { totalCount } authorCanPushToRepository author { __typename login } } }
  comments(last: 20) { nodes { id createdAt author { __typename login } } pageInfo { hasPreviousPage startCursor } }
  commits(last: 1) { nodes { commit { statusCheckRollup { state contexts(first: 100) { totalCount nodes { __typename ... on CheckRun { id name status conclusion completedAt } ... on StatusContext { id context state createdAt } } } } } } }`;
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
  merge_access?: string;
  ci_recheck?: string;
  changed_files?: number;
  unresolved_thread?: string;
  behind_base?: string;
  head_sha: string;
  base_ref?: string;
  head_ref?: string;
  default_branch?: string;
  mergeable: string;
  merge_state: string;
  review_decision: string | null;
  checks: string | null;
  ci_failures?: CiFailure[];
  created_at: string;
  updated_at: string;
  synced_at: string;
  /** Latest comment or review by a human other than the author; one newer than a park or a dispatched question ends it. */
  commented_at?: string;
  comment_ids?: string[];
  /** Checks held by a deployment protection rule: they run only once someone approves them. */
  awaiting_approval?: string[];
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

interface CiFailure { name: string; id: string }
// Old records cannot distinguish a human acceptance from an automatic one.
// Honor those records only on their original head. New records always name a run.
type CiSuppression = string | { head: string; failures: (CiFailure & { reason: string; recheckAt?: number })[] };
type Suppressions = Record<string, CiSuppression>;
const ciSuppressPath = (ledger: string) => join(dirname(ledger), "authored_ci_suppressed");
export function readCiSuppressed(path = AUTHORED_LEDGER): Suppressions {
  try {
    return store.map(ciSuppressPath(path));
  } catch {
    return {};
  }
}
const FAILED = new Set(["FAILURE", "ERROR"]);
// Approval-gated checks stay red until a reviewer approves, so they never count against the author before review.

/** Keep the original rollup for merge safety. Only the author-work classification
 * discounts diagnosed failures. Unidentified and off-page failures stay visible. */
function checkSummary(rollup: any, gated: string[], ignored: CiFailure[] = []) {
  const nodes: any[] | undefined = rollup?.contexts?.nodes;
  const failures: CiFailure[] = [];
  if (!nodes) return { state: rollup?.state ?? null, failures };
  let failed = false;
  let pending = false;
  for (const c of nodes) {
    if (!c || approvalGated(c.name ?? c.context, gated)) continue;
    const run = c.__typename === "CheckRun" || "conclusion" in c;
    if (run ? c.status !== "COMPLETED" : ["PENDING", "EXPECTED"].includes(c.state)) {
      pending = true;
      continue;
    }
    if (run ? ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(c.conclusion) : c.state === "SUCCESS") continue;
    const name = run ? c.name : c.context;
    const at = run ? c.completedAt : c.createdAt;
    if (name && c.id && at) {
      const id = c.id + "@" + at;
      if (ignored.some((f) => f.name === name && f.id === id)) continue;
      failures.push({ name, id });
    }
    failed = true;
  }
  const partial = (rollup.contexts.totalCount ?? 0) > nodes.length;
  const state = failed || (partial && FAILED.has(rollup.state)) ? "FAILURE"
    : pending ? "PENDING" : partial ? rollup.state ?? null : "SUCCESS";
  return { state, failures };
}

export function checksState(rollup: any, gated: string[] = approvalGatedChecks()): string | null {
  return checkSummary(rollup, gated).state;
}

/** Checks a deployment protection rule holds until someone approves the run. */
export const awaitingApproval = (rollup: any, gated: string[] = approvalGatedChecks()): string[] =>
  (rollup?.contexts?.nodes ?? []).filter((c: any) => c?.status === "WAITING" && !approvalGated(c.name, gated)).map((c: any) => c.name);

function machineAccounts(config = localConfig()): Set<string> {
  const logins: string[] = config.authored_machine_accounts ?? [];
  return new Set(logins.map(login => login.toLowerCase()));
}

/** Only an approval with neither a review body nor inline feedback is silent. */
function humanComments(n: any, machines: Set<string>): Pick<AuthoredRow, "commented_at" | "comment_ids"> {
  const reviews = (n.latestReviews?.nodes ?? []).filter((r: any) => r?.submittedAt && (r.state !== "APPROVED" || r.body?.trim() || r.comments?.totalCount));
  const events = [...(n.comments?.nodes ?? []), ...reviews.map((r: any) => ({ ...r, createdAt: r.submittedAt }))]
    .filter(c => c?.author && isHumanActor({ login: c.author.login, type: c.author.__typename }) &&
      !machines.has(c.author.login.toLowerCase()) && c.author.login !== n.author?.login && Number.isFinite(Date.parse(c.createdAt)))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const at = events[0]?.createdAt;
  return {
    ...(at ? { commented_at: at } : {}),
    comment_ids: events.filter(c => c.id && Date.parse(c.createdAt) === Date.parse(at)).map(c => c.id).sort(),
  };
}

/** GitHub answers UNKNOWN while it recomputes: the last computed conflict of the same head stands, else the reason flips and drops the park. */
export function keepConflict(n: any, prev?: AuthoredRow): any {
  return n.mergeable === "UNKNOWN" && prev?.mergeable === "CONFLICTING" && prev.head_sha === n.headRefOid ? { ...n, mergeable: "CONFLICTING" } : n;
}

export function toRow(n: any, now: string, suppressed: Suppressions = {}, machines = machineAccounts()): AuthoredRow {
  const rollup = n.commits?.nodes?.[0]?.commit?.statusCheckRollup;
  const gated = approvalGatedChecks();
  const summary = checkSummary(rollup, gated);
  const checks = summary.state;
  const accepted = suppressed[n.url];
  const diagnosed = typeof accepted === "object" && accepted?.head === n.headRefOid ? accepted.failures : [];
  const at = Date.parse(now) || Date.now();
  const deadline = (f: typeof diagnosed[number]) => f.recheckAt ?? Date.parse(f.id.split("@").at(-1)!) + FOLLOW_UP_MS;
  const ignored = diagnosed.filter((f) => deadline(f) > at);
  const due = diagnosed.filter((f) => !ignored.includes(f) && summary.failures.some((v) => v.id === f.id && v.name === f.name));
  const recheck = due.map((f) => f.id + ":" + (f.recheckAt ?? "legacy")).sort().join(",");
  const effective = ignored.length ? checkSummary(rollup, gated, ignored) : summary;
  const awaiting = awaitingApproval(rollup, gated);
  const rv = reviewers(n);
  const legacy = typeof accepted === "string" && accepted === n.headRefOid && FAILED.has(checks ?? "");
  const unresolved = n.reviewThreads?.nodes?.find((t: any) => t?.isResolved === false);
  const reason = classify({ ...n, unresolvedThreads: !!unresolved, checks: legacy ? null : effective.state }, rv);
  return {
    url: n.url,
    repository: n.repository.nameWithOwner,
    pr_number: n.number,
    title: n.title,
    author: n.author?.login ?? "",
    // A zero diff may also mean conflict resolution lost the intended changes. The responder verifies it.
    status: (!n.isDraft && n.changedFiles === 0) || (reason === "waiting_ci" && awaiting.length) ? "mine_changes_requested" : ball(reason),
    reason,
    pending_reviewers: rv.pending,
    responded_reviewers: rv.responded.map((r) => `${r.login}:${r.state}${r.canPush ? "" : ":no-push"}`),
    auto_merge: !!n.autoMergeRequest,
    merge_access: mergeAccess(n.repository),
    ...(recheck ? { ci_recheck: recheck } : {}),
    changed_files: n.changedFiles,
    ...(reason === "unresolved_threads" && unresolved?.id ? { unresolved_thread: unresolved.id } : {}),
    ...(reason === "behind" && n.baseRefOid ? { behind_base: n.baseRefOid } : {}),
    head_sha: n.headRefOid,
    base_ref: n.baseRefName,
    head_ref: n.headRefName,
    default_branch: n.repository.defaultBranchRef?.name,
    mergeable: n.mergeable,
    merge_state: n.mergeStateStatus,
    review_decision: n.reviewDecision ?? null,
    checks,
    ...(!legacy && effective.failures.length ? { ci_failures: effective.failures } : {}),
    created_at: n.createdAt,
    updated_at: n.updatedAt,
    synced_at: now,
    ...humanComments(n, machines),
    ...(awaiting.length ? { awaiting_approval: awaiting } : {}),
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

/** A resolved first page does not prove that a blocked PR has no outstanding conversations. */
export function withThreadBlocker(n: any, run = gh): any {
  if (n?.mergeStateStatus !== "BLOCKED") return n;
  let threads = n.reviewThreads;
  const seen = new Set<string>();
  while (threads?.pageInfo?.hasNextPage && !threads.nodes.some((t: any) => t?.isResolved === false)) {
    const cursor = threads.pageInfo.endCursor;
    if (!cursor || seen.has(cursor)) throw new Error("invalid review thread cursor");
    seen.add(cursor);
    const [owner, repo] = n.repository.nameWithOwner.split("/");
    const query = `query($owner:String!, $repo:String!, $n:Int!, $cursor:String!) {
      repository(owner:$owner,name:$repo) { pullRequest(number:$n) { headRefOid
        reviewThreads(first:100,after:$cursor) { nodes { id isResolved } pageInfo { hasNextPage endCursor } }
      } }
    }`;
    const pr = JSON.parse(run(["api", "graphql", "-f", "query=" + query, "-F", "owner=" + owner, "-F", "repo=" + repo,
      "-F", "n=" + n.number, "-f", "cursor=" + cursor])).data.repository.pullRequest;
    if (pr.headRefOid !== n.headRefOid) throw new Error("PR changed while reading review threads");
    threads = pr.reviewThreads;
  }
  return { ...n, reviewThreads: threads };
}

// Include the current second even before a wait is set. Otherwise the first
// page can hide a pre-Hold response that looks new on the next sync.
function withReplies(n: any, park: Park | undefined, question: Dispatch | undefined, machines: Set<string>, run = gh): any {
  const waits = [park, question].filter((w): w is Park | Dispatch => !!w && w.head === n.headRefOid && Number.isFinite(Date.parse(w.at)));
  const now = Date.now();
  const seen = new Set<string>();
  let page = n.comments;
  while (page?.pageInfo?.hasPreviousPage) {
    const reply = humanComments(n, machines);
    const pending = waits.filter(w => !responseAfter(reply, w));
    const since = Math.floor(Math.min(now, ...pending.map(w => Date.parse(w.at))) / 1000) * 1000;
    if (page.nodes.some((c: any) => Date.parse(c?.createdAt) < since)) break;
    const cursor = page.pageInfo.startCursor;
    if (!cursor || seen.has(cursor)) throw new Error("invalid comment cursor");
    seen.add(cursor);
    const [owner, repo] = n.repository.nameWithOwner.split("/");
    const query = `query($owner:String!, $repo:String!, $n:Int!, $cursor:String!) {
      repository(owner:$owner,name:$repo) { pullRequest(number:$n) { headRefOid
        comments(last:100,before:$cursor) { nodes { id createdAt author { __typename login } } pageInfo { hasPreviousPage startCursor } }
      } }
    }`;
    const pr = JSON.parse(run(["api", "graphql", "-f", "query=" + query, "-F", "owner=" + owner, "-F", "repo=" + repo,
      "-F", "n=" + n.number, "-f", "cursor=" + cursor])).data.repository.pullRequest;
    if (pr.headRefOid !== n.headRefOid) throw new Error("PR changed while reading comments");
    page = pr.comments;
    n = { ...n, comments: { nodes: [...page.nodes, ...n.comments.nodes] } };
  }
  return n;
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
  resumeCloses(path);
  const now = new Date().toISOString();
  const sup = readCiSuppressed(path);
  const { nodes, error } = fetchAll();
  const before = new Map(readAuthored(path).map((r) => [r.url, r]));
  const parked = readParked(path), dispatched = readDispatched(path), machines = machineAccounts();
  const fresh = nodes.map((n) => {
    const prev = before.get(n.url);
    try {
      n = withThreadBlocker(n);
    } catch (error) {
      console.warn(`thread lookup failed for ${n.url}: ${error}`);
    }
    try {
      n = withReplies(n, parked[n.url], dispatched[n.url], machines);
    } catch (error) {
      console.warn(`comment lookup failed for ${n.url}: ${error}`);
      if (prev && prev.head_sha === n.headRefOid) {
        const row = toRow(keepConflict(n, prev), now, sup, machines);
        return { ...row, commented_at: prev.commented_at, comment_ids: prev.comment_ids };
      }
    }
    return toRow(keepConflict(n, prev), now, sup, machines);
  }).sort((a, b) => a.url.localeCompare(b.url));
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
  comment_ids?: string[];
  question_id?: string;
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
  comment_ids?: string[];
  head: string;
  activity: string;
  note: string;
  at: string;
  /** When a worker re-checks what the park waits on; null = a human Hold until a push or a new human response. */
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
const samePark = (row: AuthoredRow, k?: Park): k is Park =>
  k?.head === row.head_sha && (followUpAt(k) === null || k.activity === activityKey(row));
// GitHub timestamps have second precision. Inside the same second, only a
// previously unseen response ID can distinguish a reply from an earlier comment.
// Legacy waits have no snapshot, so an ambiguous timestamp alone never ends them.
function responseAfter(row: Pick<AuthoredRow, "commented_at" | "comment_ids">, wait: { at: string; comment_ids?: string[] }): string | null {
  if (!row.commented_at) return null;
  const response = Date.parse(row.commented_at), start = Date.parse(wait.at);
  if (response > start) return row.commented_at;
  if (response % 1000 === 0 && response === Math.floor(start / 1000) * 1000 && wait.comment_ids) {
    const fresh = row.comment_ids?.filter(id => !wait.comment_ids!.includes(id));
    if (fresh?.length) return [row.commented_at, ...fresh].join(":");
  }
  return null;
}

/** What ended a park on an unchanged head (a comment or the follow-up time), or null while it holds or none applies. */
export function parkEnded(row: AuthoredRow, p: Record<string, Park>, now = Date.now()): { by: "comment" | "due"; key: string } | null {
  const k = p[row.url];
  if (!samePark(row, k)) return null;
  const key = responseAfter(row, k);
  if (key) return { by: "comment", key };
  const due = followUpAt(k);
  return due && Date.parse(due) <= now ? { by: "due", key: due } : null;
}
export const isParked = (row: AuthoredRow, p: Record<string, Park>, now = Date.now()) => samePark(row, p[row.url]) && !parkEnded(row, p, now);

export function humanHold(row: AuthoredRow, p: Record<string, Park>): boolean {
  return isParked(row, p) && followUpAt(p[row.url]!) === null;
}

// Older servers wrote this exact notice at the attempt limit without a decision to make.
const retryNotice = (q: Dispatch) => q.options?.length === 1 && q.options[0] === "手元で対応する" &&
  /^自動対応を\d+回試しましたが [a-z_]+ が解消しません。どうしますか？$/.test(q.reason);

/** The question asked at this head is still open: a human comment or review after it is new work. */
const asked = (row: AuthoredRow, q?: Dispatch): q is Dispatch => q?.head === row.head_sha && !retryNotice(q) && !responseAfter(row, q);
// A conflict is never parked on a human: the worker owns resolving it, so a dispatch does not hold a conflicting PR.
export const isDispatched = (row: AuthoredRow, d: ReturnType<typeof readDispatched>) => row.reason !== "conflicting" && asked(row, d[row.url]);

/** The response is complete once the ball is with the reviewers (or a human took it over). */
export const responded = (row: AuthoredRow, d: ReturnType<typeof readDispatched>, p: Record<string, Park> = {}) =>
  row.status !== "mine_changes_requested" || isDispatched(row, d) || isParked(row, p);

// Activity key: a new push or a new reviewer response is new work; the worker's own comments are not.
export const activityKey = (row: AuthoredRow, includeFailures = true) => [
  row.reason, ...(row.behind_base ? [row.behind_base] : []), ...(row.unresolved_thread ? [row.unresolved_thread] : []), ...(row.changed_files === 0 ? ["empty"] : []), ...row.pending_reviewers, ...row.responded_reviewers,
  ...(includeFailures && row.ci_recheck ? [row.ci_recheck] : []),
  ...(includeFailures && row.reason === "ci_failed" ? (row.ci_failures ?? []).map((f) => f.id).sort() : []),
].join(",");

export interface AuthoredTarget {
  url: string;
  scope: `authored-${Reason | "empty"}`;
  head: string;
  updated: string;
  priority: number;
  /** Reviewer responses and my answers: a change jumps the run brakes. */
  trigger: string;
}
export function authoredTargets(rows: AuthoredRow[], d: ReturnType<typeof readDispatched>, dec: Decisions = {}, p: Record<string, Park> = {}): AuthoredTarget[] {
  return rows
    .filter((r) => !closing(r, dec) && r.status === "mine_changes_requested" && r.reason !== "draft" && !isDispatched(r, d) && !isParked(r, p))
    .map((r) => {
      const q = d[r.url];
      const key = q?.head === r.head_sha && responseAfter(r, q);
      const ended = parkEnded(r, p) ?? (key ? { by: "comment" as const, key } : null);
      const answered = dec[r.url]?.at ?? "";
      return {
        url: r.url,
        scope: `authored-${r.changed_files === 0 ? "empty" : r.reason}` as const,
        head: r.head_sha,
        // An ended park or question is new input on an unchanged PR; without it in the key the queue sees the job it already finished.
        updated: [activityKey(r), answered, ...(ended ? [`${ended.by}:${ended.key}`] : [])].join("|"),
        priority: 60,
        trigger: [r.responded_reviewers.join(","), answered, ...(r.ci_recheck ? [r.ci_recheck] : []), ...(ended?.by === "comment" ? [ended.key] : [])].join("|"),
      };
    });
}

// Human answers to dispatched questions; an answer at the current head re-queues the worker with it.
export interface Decision {
  /** Persisted with the answer before the first network call. Only the claimant may send it. */
  closing?: { question_id: string; row: AuthoredRow; pid?: number; options?: string[] };
  close_failure?: { attempts: number; error: string; at: string };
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
  question_id?: string;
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
const closing = (r: AuthoredRow, decisions: Decisions) => !!decisions[r.url]?.closing && decisions[r.url]!.head === r.head_sha;
export function closeFailure(row: AuthoredRow, decisions: Decisions) {
  const a = decisions[row.url];
  if (!a?.close_failure || a.head !== row.head_sha) return null;
  return { kind: "close_failed", item: row.url, ...a.close_failure, retrying: !!a.closing };
}

const canClose = () => {
  const app = localConfig().authored_auto_merge_app;
  return typeof app === "string" && !!app.trim();
};
const choices = (q: Dispatch, enabled: boolean) =>
  [...new Set([...(q.options ?? []), RETRY, CLOSE, HOLD])].filter(option => enabled || option.trim() !== CLOSE);

/** Dispatched heads still waiting for the human; held ones stay listed but sort last. */
export function pendingDecisions(rows: AuthoredRow[], d: Record<string, Dispatch>, dec: Decisions, enabled = canClose()): PendingDecision[] {
  return rows
    .filter((r) => r.status === "mine_changes_requested" && r.reason !== "draft" && isDispatched(r, d))
    .map((r) => {
      const q = d[r.url];
      const a = dec[r.url];
      const answered = a?.head === r.head_sha && !a.close_failure && a.at >= q.at;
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
      question_id: q.question_id ?? Bun.SHA256.hash(JSON.stringify([r.url, q.head, q.at, q.reason, q.options]), "hex"),
      options: choices(q, enabled),
      asked_at: q.at,
      held,
    }))
    .sort((a, b) => Number(a.held) - Number(b.held) || a.asked_at.localeCompare(b.asked_at));
}

function closeAuthored(row: AuthoredRow, at: string): void {
  const app = localConfig().authored_auto_merge_app;
  if (typeof app !== "string" || !app.trim()) throw new Error("authored_auto_merge_app is not set");
  const run = (args: string[]) => {
    const r = exec(["gh", ...args], { env: { ...process.env, GHTKN_APP: app }, timeoutMs: 120_000 });
    if (r.code) throw new Error("gh " + args[0] + " failed: " + (r.timedOut ? "timeout" : r.stderr.trim() || `exit ${r.code}`));
    return r.stdout;
  };
  closeIfOpen(row, at, run);
}

/** A lost response can mean the previous close landed. Never close a later
 * reopening, even if it uses the same head. */
export function closeIfOpen(row: AuthoredRow, at: string, run: typeof gh): void {
  const view = mergeView(row.repository, row.pr_number, run);
  const live = view.live;
  if (live?.url === row.url && (live.state === "CLOSED" || live.state === "MERGED")) return;
  if (live?.url === row.url && live.state === "OPEN" && (live.isDraft === true ||
      (live.headRefOid && live.headRefOid !== row.head_sha) ||
      Date.parse(live.lastReopen?.nodes?.[0]?.createdAt) >= Math.floor(Date.parse(at) / 1000) * 1000))
    throw new SupersededClose("close superseded by a draft, push or reopening");
  assertLiveAuthored(row, () => view);
  run(["pr", "close", row.url]);
}

class SupersededClose extends Error {}
type Close = (row: AuthoredRow, at: string) => void;

// A transport failure may hide a successful write. Only a definite refusal returns the choice to the user.
function closeRefused(message: string): boolean {
  if (/HTTP 401\b|bad credentials|rate.?limit|too many requests|abuse detection|retry.after|timed? ?out/i.test(message)) return false;
  return /HTTP (?:400|403|404|410|422)\b|resource not accessible|permission denied|not authorized|not permitted|forbidden|insufficient permissions|does not have permission|authored_auto_merge_app is not set|not a current open non-draft PR authored by the viewer/i.test(message);
}

function finishClose(path: string, answer: Decision, close: Close): void {
  const { row, question_id } = answer.closing!;
  let failure: string | undefined;
  try {
    close(row, answer.at);
  } catch (error) {
    if (!(error instanceof SupersededClose)) failure = error instanceof Error ? error.message : String(error);
    throw error;
  } finally {
    store.updateMap<Decision>(decisionPath(path), decisions => {
      const current = decisions[row.url];
      if (current?.closing?.question_id === question_id) {
        if (failure === undefined) {
          delete current.closing;
          delete current.close_failure;
        } else {
          const at = new Date().toISOString();
          current.close_failure = { attempts: (current.close_failure?.attempts ?? 0) + 1, error: failure, at };
          if (closeRefused(failure)) {
            const { options } = current.closing;
            delete current.closing;
            // Commit a fresh question together with releasing the claim. A stale button cannot close again.
            store.updateMap<Dispatch>(dispatchPath(path), d => {
              d[row.url] ??= { head: row.head_sha, reason: current.question, options, at,
                comment_ids: row.comment_ids, question_id: crypto.randomUUID() };
              return d;
            });
          } else delete current.closing.pid;
        }
      }
      return decisions;
    });
  }
}

/** The sync child also recovers a crash before the write or before local acknowledgement. */
export function resumeCloses(path: string, close: Close = closeAuthored): void {
  for (const [url, previous] of Object.entries(readDecisions(path))) {
    if (!previous.closing) continue;
    const claimed = store.dbFor(path).transaction(() => {
      const decisions = readDecisions(path);
      const answer = decisions[url];
      const intent = answer?.closing;
      if (!intent || intent.question_id !== previous.closing!.question_id || (intent.pid && pidAlive(intent.pid))) return;
      intent.pid = process.pid;
      writeMap(decisionPath(path), decisions);
      return answer;
    }).immediate();
    if (claimed) {
      try { finishClose(path, claimed, close); }
      catch (e) { console.warn(`close for ${url}: ${e}`); }
    }
  }
}

/** Commit the displayed generation and its answer together. GitHub runs outside SQLite. */
export function decidePending(path: string, url: string, head: string, questionId: string, choice: string, custom = false, close: Close = closeAuthored): Decision {
  const answer = store.dbFor(path).transaction(() => {
    const rows = readAuthored(path);
    const enabled = close !== closeAuthored || canClose();
    const current = pendingDecisions(rows, readDispatched(path), readDecisions(path), enabled)
      .find((p) => p.url === url && p.head === head);
    if (!questionId || current?.question_id !== questionId) throw new Error("question is stale");
    if (!custom && !current.options.includes(choice.trim())) throw new Error("invalid choice");
    const intent = !custom && choice.trim() === CLOSE ? { question_id: questionId, row: rows.find(r => r.url === url)!, pid: process.pid } : undefined;
    return decide(path, url, head, choice, custom, "human", intent);
  }).immediate();
  if (answer.closing) {
    finishClose(path, answer, close);
    delete answer.closing;
  }
  return answer;
}

/** Record an answer; HOLD parks the head, any other choice releases it so the queue picks it up again. */
export function decide(path: string, url: string, head: string, choice: string, custom = false, by: "human" | "auto" = "human", intent?: Decision["closing"]): Decision {
  const d = readDispatched(path);
  const q = d[url];
  if (!q || q.head !== head || retryNotice(q)) throw new Error("question is stale (new push or not dispatched)");
  const allowed = choices(q, !!intent || canClose());
  choice = choice.trim();
  if (custom ? !choice || choice.length > 2000 : !allowed.includes(choice)) throw new Error(`invalid choice: ${choice.slice(0, 80)}`);
  const dec = readDecisions(path);
  if (dec[url]?.head === head && dec[url]?.closing) throw new Error("close is pending");
  const a: Decision = { head, question: q.reason, choice, at: new Date().toISOString(), by };
  dec[url] = intent ? { ...a, closing: { ...intent, options: q.options } } : a;
  writeMap(decisionPath(path), dec);
  store.append(historyPath(path), { ...a, url, options: allowed });
  delete d[url];
  writeMap(dispatchPath(path), d);
  // Hold means "wait on others at this head": park it so it leaves the decide tab and comes back on a push or review.
  if (choice === HOLD) park(path, url, `${HOLD}: ${q.reason}`, true);
  return dec[url]!;
}

// A failed GitHub read also exits 1, so give the queue a distinct signal to start work.
export const START_AUTHORED = 3;
// strict=false is the pre-agent check: a dispatched PR still needs the agent when its human answer arrives.
export function check(path: string, url: string, strict = true, run = gh): number {
  const m = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)$/.exec(url);
  if (!m) throw new Error(`invalid PR URL: ${url}`);
  const live = JSON.parse(run(["api", "graphql", "-f", `query=${ONE}`, "-F", `owner=${m[1]}`, "-F", `repo=${m[2]}`, "-F", `n=${m[3]}`])).data.repository.pullRequest;
  if (typeof live?.isDraft !== "boolean") throw new Error("missing live draft state");
  const all = readAuthored(path);
  const rows = all.filter((r) => r.url !== url);
  if (live.state !== "OPEN") {
    writeAuthored(path, rows);
    console.log(`done\t${url}\t${live.state}`);
    return 0;
  }
  const machines = machineAccounts(), parked = readParked(path), dispatched = readDispatched(path);
  const current = withReplies(withThreadBlocker(live, run), parked[url], dispatched[url], machines, run);
  const row = toRow(keepConflict(current, all.find((r) => r.url === url)), new Date().toISOString(), readCiSuppressed(path), machines);
  writeAuthored(path, [...rows, row].sort((a, b) => a.url.localeCompare(b.url)));
  // GitHub is still computing mergeability; a reason derived from it is not a verdict yet.
  const ok = live.isDraft || humanHold(row, readParked(path)) || (live.mergeable !== "UNKNOWN" && (strict ? responded(row, readDispatched(path), readParked(path)) : row.status !== "mine_changes_requested"));
  for (const f of row.ci_failures ?? []) console.log("ci-failure\t" + JSON.stringify(f));
  console.log(`${ok ? "done" : "still-mine"}\t${url}\t${row.status}\t${row.reason}`);
  return ok ? 0 : strict ? 1 : START_AUTHORED;
}

export function suppressCi(path: string, url: string, id: string, reason: string): void {
  if (!id || !reason.trim()) throw new Error("suppress-ci requires --check-id and --reason");
  const row = readAuthored(path).find((r) => r.url === url);
  if (!row || row.reason === "draft" || !FAILED.has(row.checks ?? "")) throw new Error("no current failing PR: " + url);
  const failure = row.ci_failures?.find((f) => f.id === id);
  if (!failure) throw new Error("unknown or stale failing check; refresh with check <URL>");
  store.updateMap<CiSuppression>(ciSuppressPath(path), (records) => {
    const prev = records[url];
    if (prev === row.head_sha) return records;
    const others = typeof prev === "object" && prev.head === row.head_sha ? prev.failures.filter((f) => f.id !== id) : [];
    records[url] = { head: row.head_sha, failures: [...others, { ...failure, reason: reason.trim(), recheckAt: Date.now() + FOLLOW_UP_MS }] };
    return records;
  });
  console.log(`ci-suppressed\t${url}\t${row.head_sha}\t${id}`);
}

/** Hand the ball to others at this head without a question; clears any open question for the PR. Repeating it on unchanged activity backs off. */
export function park(path: string, url: string, note: string, hold = false): Park {
  const row = readAuthored(path).find((r) => r.url === url);
  if (!row) throw new Error(`not in authored list: ${url}`);
  if (!note.trim()) throw new Error("--note is required");
  const p = readParked(path);
  if (!hold && humanHold(row, p)) return p[url]!;
  const now = Date.now();
  const ended = parkEnded(row, p, now);
  const n = samePark(row, p[url]) && ended?.by !== "comment"
    ? (p[url]!.follow_ups ?? 0) + Number(ended?.by === "due") : 0;
  p[url] = {
    head: row.head_sha,
    activity: activityKey(row, !hold),
    comment_ids: row.comment_ids,
    note: note.trim().slice(0, 500),
    at: new Date(now).toISOString(),
    // A temporary signing or access failure clears by itself, so its retry does not back off for days.
    follow_up_at: hold ? null : new Date(now + (note.trim().startsWith("retry:") ? 60 * 60_000 : FOLLOW_UP_MS * 2 ** Math.min(n, 4))).toISOString(),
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

/** A review alone is not evidence of a request. Team requests do not authorize individual notifications. */
export function awaitingReRequest(row: AuthoredRow, run = gh): string[] {
  const candidates = row.responded_reviewers.map((r) => r.split(":")).filter(([, state]) => state !== "APPROVED").map(([login]) => login!);
  if (!candidates.length) return [];
  try {
    const pages = JSON.parse(run(["api", "--paginate", "--slurp", `repos/${row.repository}/issues/${row.pr_number}/events?per_page=100`]));
    const prior = new Set(pages.flat().filter((e: any) => e.event === "review_requested").map((e: any) => e.requested_reviewer?.login));
    return candidates.filter((login) => prior.has(login));
  } catch {
    console.warn(`review request history unavailable; no requests sent\t${row.url}`);
    return [];
  }
}

const REQUEST_FAILED = "Review request failed; recheck GitHub before retrying";
/** GitHub notifies reviewers when they are requested again. */
export function reRequest(path: string, url: string, run = gh, view?: typeof mergeView): void {
  check(path, url, true, run);
  const row = readAuthored(path).find((r) => r.url === url);
  if (!row) throw new Error(`not in authored list: ${url}`);
  if (humanHold(row, readParked(path))) return console.log(`Hold\t${url}`);
  const logins = awaitingReRequest(row, run);
  if (!logins.length) return console.log(`nobody-to-re-request\t${url}`);
  const current = (view ?? mergeView)(row.repository, row.pr_number);
  assertLiveAuthored(row, () => current);
  const machines = machineAccounts();
  const fresh = toRow(withReplies(current.live, readParked(path)[url], readDispatched(path)[url], machines, run), "", readCiSuppressed(path), machines);
  if (activityKey(fresh) !== activityKey(row) || fresh.commented_at !== row.commented_at)
    throw new Error("review activity changed; check again before requesting review");
  try {
    run(["api", "-X", "POST", `repos/${row.repository}/pulls/${row.pr_number}/requested_reviewers`, ...logins.flatMap((l) => ["-f", `reviewers[]=${l}`])]);
  } catch (error) {
    // A timeout may have happened after delivery. Reconcile before scheduling another attempt.
    check(path, url, true, run);
    const latest = readAuthored(path).find((r) => r.url === url);
    if (latest?.reason !== "re_request" || latest.head_sha !== row.head_sha ||
        activityKey(latest) !== activityKey(row) || latest.commented_at !== row.commented_at) throw error;
    park(path, url, REQUEST_FAILED);
    console.warn(`re-request failed; parked\t${url}\t${(error as Error).message}`);
    return;
  }
  console.log(`re-requested\t${url}\t${logins.join(",")}`);
  check(path, url, true, run);
}

const APPROVAL_WAIT = /^(?:waits?:\s*)?(?:approvals?|承認待ち)$|\b(?:PR|pull request|reviewer|code review) approvals?\b|\bre-?review\b|(?:PR|プルリク|レビュー)の?承認待ち|再レビュー|レビュー待ち/i;
/** A worker's park. Waiting for an approval nobody is asked for never ends, so it is refused until the reviewers are requested again. */
export function workerPark(path: string, url: string, note: string, run = gh, env = process.env): Park {
  const since = store.map<{ started_at?: string }>(join(dirname(path), "queue"))[url]?.started_at ?? "";
  refuseAfterHandOff(url, since, env, join(dirname(path), "ai_escalations"));
  check(path, url, true, run);
  const row = readAuthored(path).find((r) => r.url === url);
  if (row?.reason === "re_request" && APPROVAL_WAIT.test(note.trim())) {
    const parked = readParked(path);
    if (parked[url]?.note === REQUEST_FAILED && isParked(row, parked)) return parked[url]!;
    const pending = awaitingReRequest(row, run);
    if (pending.length) throw new Error(`${pending.join(", ")} reviewed and is not requested again: handle the feedback, then run re-request ${url}`);
  }
  return park(path, url, note);
}

function dispatch(path: string, url: string, question: string, options: string[], scope: Gate): void {
  const row = readAuthored(path).find((r) => r.url === url);
  if (!row) throw new Error(`not in authored list: ${url}`);
  if (humanHold(row, readParked(path))) throw new Error("PR is on Hold");
  const reason = gate(url, question, scope);
  store.updateMap<Dispatch>(dispatchPath(path), (d) => {
    if (closing(row, readDecisions(path))) throw new Error("close is pending");
    d[url] = { comment_ids: row.comment_ids, question_id: crypto.randomUUID(), head: row.head_sha, reason, at: new Date().toISOString(), ...(options.length ? { options } : {}) };
    return d;
  });
  console.log(`dispatched\t${url}`);
}

const VIEW = `
query($owner: String!, $repo: String!, $n: Int!) {
  viewer { login }
  repository(owner: $owner, name: $repo) {
    viewerDefaultMergeMethod
    pullRequest(number: $n) {
      ${PR_FIELDS}
      lastReopen: timelineItems(last: 1, itemTypes: [REOPENED_EVENT]) { nodes { ... on ReopenedEvent { createdAt } } }
      timelineItems(last: 1, itemTypes: [AUTO_MERGE_DISABLED_EVENT, AUTO_MERGE_ENABLED_EVENT]) {
        nodes { __typename ... on AutoMergeDisabledEvent { actor { login } } }
      }
    }
  }
}`;
const METHOD: Record<string, string> = { MERGE: "--merge", SQUASH: "--squash", REBASE: "--rebase" };

export type MergeCheck = { ok: true; method: string; now: boolean; admin?: boolean } | { ok: false; reason: string };
// Enable auto-merge only on the user's own open, non-draft PR at the exact head recorded in the list.
export function mergeCheck(row: AuthoredRow, live: any, viewer: string, defaultMethod: string, adminAfterHours?: number, nowMs = Date.now()): MergeCheck {
  if (!live || live.state !== "OPEN") return { ok: false, reason: `not open (${live?.state ?? "missing"})` };
  if (disabledByViewer(live, viewer)) return { ok: false, reason: "auto-merge disabled by author" };
  if (live.author?.login !== viewer) return { ok: false, reason: "not authored by viewer" };
  if (live.headRefOid !== row.head_sha) return { ok: false, reason: "head changed since sync" };
  if (row.reason === "draft" || live.isDraft !== false) return { ok: false, reason: "draft" };
  if (live.changedFiles === 0) return { ok: false, reason: "empty diff requires verification by the responder" };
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

/** A cached question or stack can outlive a conversion back to draft. */
export function assertLiveAuthored(row: AuthoredRow, view = mergeView): void {
  const { live, viewer } = view(row.repository, row.pr_number);
  if (row.reason === "draft" || live?.isDraft !== false || live.state !== "OPEN" ||
      live.author?.login !== viewer || live.headRefOid !== row.head_sha || live.url !== row.url)
    throw new Error(`not a current open non-draft PR authored by the viewer: ${row.url}`);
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
// A fork has no unique top. Its root can land independently on the default branch.
function forked(chain: AuthoredRow[], all: AuthoredRow[]): boolean {
  return all.some((r) => r.repository === chain[0]!.repository && chain.some((c) => c.head_ref && r.base_ref === c.head_ref) && !chain.includes(r));
}
export function stackPlan(row: AuthoredRow, all: AuthoredRow[]): StackPlan {
  if (!row.base_ref || !row.default_branch) return { kind: "skip", reason: "base ref unknown (run sync)" };
  const chain = stackOf(row, all);
  const branching = forked(chain, all);
  const root = row === chain[0] && row.base_ref === row.default_branch;
  if ((branching && root ? [row] : chain).some((r) => r.changed_files === 0)) return { kind: "skip", reason: "empty diff requires verification by the responder" };
  const top = chain[chain.length - 1]!;
  const kind = stackDecision({
    baseKnown: true,
    single: root && (chain.length === 1 || branching),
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

function disabledByViewer(live: any, viewer: string): boolean {
  const event = live?.timelineItems?.nodes?.[0];
  return !live?.autoMergeRequest && event?.__typename === "AutoMergeDisabledEvent" && event.actor?.login === viewer;
}

// Old rows stored only a SHA. There is no way to know whether that failure was permanent.
type EnableFailure = string | { head: string; retryAt: number | null; access?: string; checkedAt?: number };
function mergeAccess(repo: any): string | undefined {
  return typeof repo?.autoMergeAllowed === "boolean" && repo.viewerPermission
    ? String(repo.autoMergeAllowed) + ":" + repo.viewerPermission : undefined;
}
export function retryEnable(row: AuthoredRow, failure?: EnableFailure, access = row.merge_access, now = Date.now()): boolean {
  if (typeof failure !== "object" || failure.head !== row.head_sha) return true;
  if (failure.retryAt !== null) return now >= failure.retryAt;
  // A token's grants can change without a change to the user's repository role.
  return !!access && /^true:(WRITE|MAINTAIN|ADMIN)$/.test(access) &&
    (access !== failure.access || !failure.checkedAt || now >= failure.checkedAt + FOLLOW_UP_MS);
}
function enableFailure(head: string, message: string, access?: string): EnableFailure {
  const denied = /auto.merge (?:is )?(?:not (?:allowed|enabled)|disabled)|resource not accessible|not authorized|permission denied|must have (?:push|write) access/i.test(message);
  return denied ? { head, retryAt: null, access, checkedAt: Date.now() } : { head, retryAt: Date.now() + 120_000 };
}

const failedPath = (ledger: string) => join(dirname(ledger), "authored_auto_merge_failed");
function readFailed(ledger: string): Record<string, EnableFailure> {
  return store.map(failedPath(ledger));
}

function gh(args: string[]): string {
  let r = exec(["gh", ...args], { timeoutMs: 120_000 });
  // A timed-out review request may already have notified its recipients.
  for (let i = 0; args[0] === "api" && !args.includes("POST") && r.code !== 0 && i < 3 && (r.timedOut || /HTTP 5\d\d|timeout/i.test(r.stderr)); i++) {
    Bun.sleepSync(2 ** i * 1000);
    r = exec(["gh", ...args], { timeoutMs: 120_000 });
  }
  if (r.code !== 0) throw new Error(`gh ${args[0]} failed${r.timedOut ? " (timeout)" : ""}: ${r.stderr.split("\n").filter((l) => !/WRN|(?:ipg|vpng)_check|agent-guard/.test(l)).join(" ").trim()}`);
  return r.stdout;
}

export function merge(path: string, urls: string[], yes: boolean, run = gh): number {
  const all = readAuthored(path);
  const failedHeads = readFailed(path);
  const after = Number(localConfig().authored_admin_merge_after_hours) || undefined;
  const targets = urls.length
    ? urls.map((u) => all.find((r) => r.url === u) ?? ({ url: u } as AuthoredRow))
    : all.filter((r) => r.changed_files !== 0 && r.reason !== "draft" && (r.reason === "mergeable" || adminEligible(r, after) || (!r.auto_merge && retryEnable(r, failedHeads[r.url]))));
  // Any stacked target is resolved to its top member so the stack is evaluated once.
  const queue: AuthoredRow[] = [];
  for (const r of targets) {
    const chain = r.head_sha ? stackOf(r, all) : [r];
    const top = forked(chain, all) ? r : chain.at(-1)!;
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
      v = mergeView(row.repository, row.pr_number, run);
    } catch (e) {
      console.log(`skip\t${row.url}\t${(e as Error).message}`);
      failed++;
      continue;
    }
    const holds = readParked(path);
    const decisions = readDecisions(path);
    if ((plan.kind === "stack" ? plan.members : [row]).some((m) => humanHold(m, holds) || closing(m, decisions))) {
      console.log(`skip\t${row.url}\tHold`);
      continue;
    }
    const forkRoot = plan.kind === "single" && forked(stackOf(row, all), all);
    if (forkRoot && (v.live?.baseRefName !== row.default_branch || v.live?.repository?.defaultBranchRef?.name !== row.default_branch ||
        v.live?.headRefName !== row.head_ref || v.live?.reviewDecision === "REVIEW_REQUIRED" || v.live?.reviewDecision === "CHANGES_REQUESTED" ||
        v.live?.mergeable !== "MERGEABLE" || !["CLEAN", "HAS_HOOKS"].includes(v.live?.mergeStateStatus))) {
      console.log("skip\t" + row.url + "\tstack root not ready");
      continue;
    }
    const c = mergeCheck(row, v.live, v.viewer, v.defaultMethod, plan.kind === "single" && !forkRoot ? after : undefined);
    if (!c.ok) {
      console.log(`skip\t${row.url}\t${c.reason}`);
      failed++;
      continue;
    }
    if (plan.kind === "stack") {
      const nums = plan.members.map((m) => `#${m.pr_number}`).join(",");
      if (!yes) {
        console.log(`would-merge-stack\t${row.url}\t${c.method}\t${nums}`);
        continue;
      }
      try {
        for (const member of plan.members) if (member !== row) {
          const current = mergeView(member.repository, member.pr_number, run);
          assertLiveAuthored(member, () => current);
          if (disabledByViewer(current.live, current.viewer)) throw new Error(`auto-merge disabled by author: ${member.url}`);
        }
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
    if (!yes) {
      console.log(`${c.admin ? "would-admin-merge" : c.now ? "would-merge" : "would-enable"}\t${row.url}\t${c.method}\t${row.title}`);
      continue;
    }
    try {
      // A newly ready cached row can be blocked again by the time we read GitHub.
      if (!urls.length && !c.now && !retryEnable(row, failedHeads[row.url], mergeAccess(v.live.repository))) continue;
      land(row.url, row.head_sha, c.method, c.now, run, c.admin);
      delete failedHeads[row.url];
      console.log(`${c.admin ? "admin-merged" : c.now ? "merged" : "auto-merge"}\t${row.url}\t${c.method}`);
    } catch (e) {
      console.log(`fail\t${row.url}\t${(e as Error).message}`);
      if (!c.now) failedHeads[row.url] = enableFailure(row.head_sha, (e as Error).message, mergeAccess(v.live.repository));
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
      "check-id": { type: "string" },
      option: { type: "string", multiple: true },
      note: { type: "string" },
      "no-recommend": { type: "string" },
      kind: { type: "string" },
      "monthly-usd": { type: "string" },
      "plan-search": { type: "string" },
    },
  });
  const cmd = positionals[0] ?? "list";
  if (!["sync", "list", "merge", "check", "precheck", "dispatch", "decision", "suppress-ci", "park", "parked", "re-request"].includes(cmd) || (["check", "precheck", "dispatch", "decision", "suppress-ci", "park", "parked", "re-request"].includes(cmd) && !positionals[1]) || (cmd === "dispatch" && !values.reason)) {
    console.error("usage: authored-prs.ts [--ledger PATH] {sync|list [--all]|merge [--yes] [URL...]|check URL|dispatch URL --reason TEXT [--option TEXT]... [--no-recommend WHY] --kind cost|irreversible|policy|auth|others --plan-search ID [--monthly-usd N]|decision URL|suppress-ci URL --check-id ID --reason TEXT|re-request URL|park URL --note TEXT|parked URL}");
    process.exit(2);
  }
  if (cmd === "check") process.exit(check(values.ledger!, positionals[1]));
  if (cmd === "precheck") process.exit(check(values.ledger!, positionals[1], false));
  if (cmd === "suppress-ci") process.exit((suppressCi(values.ledger!, positionals[1], values["check-id"] ?? "", values.reason ?? ""), 0));
  if (cmd === "park") process.exit((workerPark(values.ledger!, positionals[1]!, values.note ?? ""), console.log(`parked\t${positionals[1]}`), 0));
  if (cmd === "re-request") process.exit((reRequest(values.ledger!, positionals[1]!), 0));
  if (cmd === "parked") {
    const k = readParked(values.ledger!)[positionals[1]!];
    if (k) console.log(`note\t${k.note}\nhead\t${k.head}\nat\t${k.at}\nfollow_up_at\t${followUpAt(k) ?? "none"}`);
    process.exit(k ? 0 : 1);
  }
  if (cmd === "dispatch") requireRecommendation(values.option ?? [], values["no-recommend"]);
  if (cmd === "dispatch") process.exit((dispatch(values.ledger!, positionals[1], values.reason!, values.option ?? [], { kind: values.kind, monthlyUsd: values["monthly-usd"], planSearch: values["plan-search"] }), 0));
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
