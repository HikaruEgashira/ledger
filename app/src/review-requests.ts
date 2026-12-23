#!/usr/bin/env bun
// Sync direct GitHub review requests into the action-scope review ledger.
import { type Program, runProgram } from "./lib/cli.ts";
import { escapeRe, localConfig, org } from "./lib/org.ts";
import {
  exec,
  type Obj,
  parseTime,
  sameValue,
  ReviewCtlError,
  timestamp,
  withLedgerLock,
  stableStringify,
  isBlank,
} from "./lib/util.ts";
import {
  ACTIVE_STATUSES,
  applyLive,
  applyRequestedLive,
  beginReviewRequest,
  DEFAULT_LEDGER,
  ghView,
  isSha,
  newRow,
  prefetchSync,
  readLedger,
  syncRows,
  writeLedger,
} from "./reviewctl/core.ts";
import { judge, rejudge } from "@hikae/ledger-core";
import { reopenOnRequest } from "./task-reviews.ts";

const SCHEMA_VERSION = 1;
const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const prUrlRe = () =>
  new RegExp(`^https://github\\.com/(?<repository>${escapeRe(org())}/[^/]+)/pull/(?<number>[1-9][0-9]*)$`);
const GRAPHQL_SEARCH_MAX = 1000;
const GRAPHQL_SEARCH = `
query($searchQuery: String!, $cursor: String) {
  search(query: $searchQuery, type: ISSUE, first: 100, after: $cursor) {
    issueCount
    nodes {
      ... on PullRequest {
        author {
          login
        }
        baseRefOid
        headRefOid
        isDraft
        latestReviews(first: 100) {
          nodes {
            author {
              login
            }
            state
          }
          pageInfo {
            hasNextPage
          }
        }
        number
        repository {
          nameWithOwner
        }
        reviewRequests(first: 100) {
          nodes {
            requestedReviewer {
              __typename
              ... on User {
                login
              }
            }
          }
          pageInfo {
            hasNextPage
          }
        }
        state
        title
        updatedAt
        url
      }
    }
    pageInfo {
      endCursor
      hasNextPage
    }
  }
}
`;

export class ReviewRequestError extends Error {}

const printJson = (value: unknown) =>
  process.stdout.write(stableStringify(value) + "\n");
const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function run(command: string[], timeoutSec = 60): { stdout: string } {
  let r;
  try {
    r = exec(command, { timeoutMs: timeoutSec * 1000 });
  } catch (e) {
    throw new ReviewRequestError(`cannot run ${command[0]}: ${(e as Error).message}`);
  }
  if (r.timedOut) throw new ReviewRequestError(`${command[0]} command timed out`);
  if (r.code) throw new ReviewRequestError(r.stderr.trim() || r.stdout.trim() || "command failed");
  return { stdout: r.stdout };
}

function runGh(args: string[], timeoutSec = 60): any {
  const { stdout } = run(["gh", ...args], timeoutSec);
  try {
    return JSON.parse(stdout);
  } catch {
    throw new ReviewRequestError("gh returned invalid JSON");
  }
}

function activeLogin(): string {
  const payload = runGh([
    "auth",
    "status",
    "--active",
    "--hostname",
    "github.com",
    "--json",
    "hosts",
  ]);
  const accounts: Obj[] = payload?.hosts?.["github.com"] ?? [];
  const active = accounts.filter((a) => !isBlank(a.active) && a.state === "success");
  if (active.length !== 1)
    throw new ReviewRequestError("exactly one active GitHub account is required");
  const login = active[0].login;
  if (typeof login !== "string" || !LOGIN_RE.test(login))
    throw new ReviewRequestError("active GitHub login is missing or invalid");
  return login;
}

const TRANSIENT = ["HTTP 502", "HTTP 503", "HTTP 504", "TLS handshake timeout", "unexpected EOF"];

function graphqlSearch(query: string, cursor: string | null = null): Obj {
  const args = ["api", "graphql", "-f", `query=${GRAPHQL_SEARCH}`, "-F", `searchQuery=${query}`];
  if (cursor !== null) args.push("-F", `cursor=${cursor}`);
  let payload: any;
  for (let attempt = 0; ; attempt++) {
    try {
      payload = runGh(args, 120);
      break;
    } catch (e) {
      if (
        !(e instanceof ReviewRequestError) ||
        !TRANSIENT.some((m) => e.message.includes(m)) ||
        attempt === 2
      )
        throw e;
      sleepSync(2 ** attempt * 1000);
    }
  }
  const search = payload?.data?.search;
  if (
    search === undefined ||
    typeof search !== "object" ||
    search === null ||
    Array.isArray(search)
  )
    throw new ReviewRequestError("GraphQL search returned an invalid result");
  return search;
}

const casefold = (s: string) => s.toLowerCase().replace(/ß/g, "ss");

const isDict = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

function connectionNodes(payload: Obj, field: string): unknown[] {
  const connection = payload[field];
  const nodes = isDict(connection) ? connection.nodes : undefined;
  const page = isDict(connection) ? connection.pageInfo : undefined;
  if (!Array.isArray(nodes) || !isDict(page) || page.hasNextPage !== false)
    throw new ReviewRequestError(`${field} is incomplete for ${String(payload.url ?? "unknown")}`);
  return nodes;
}

export function directRequest(payload: Obj, login: string): Obj | null {
  const requested = connectionNodes(payload, "reviewRequests").some(
    (r) =>
      isDict(r) &&
      isDict(r.requestedReviewer) &&
      r.requestedReviewer.__typename === "User" &&
      casefold(String(r.requestedReviewer.login ?? "")) === casefold(login),
  );
  return requested ? candidate(payload, login) : null;
}

export function dismissedReview(payload: Obj, login: string): Obj | null {
  const dismissed = connectionNodes(payload, "latestReviews").some(
    (r) =>
      isDict(r) &&
      isDict(r.author) &&
      casefold(String(r.author.login ?? "")) === casefold(login) &&
      r.state === "DISMISSED",
  );
  return dismissed ? candidate(payload, login) : null;
}

function candidate(payload: Obj, login: string): Obj {
  const url = String(payload.url ?? "unknown");
  const m = prUrlRe().exec(String(payload.url ?? ""));
  if (!m?.groups || payload.state !== "OPEN" || payload.number !== Number(m.groups.number))
    throw new ReviewRequestError(`live PR identity is invalid for ${url}`);
  const { baseRefOid: baseSha, headRefOid: headSha, updatedAt } = payload;
  if (!isSha(baseSha) || !isSha(headSha))
    throw new ReviewRequestError(`live PR refs are invalid for ${url}`);
  try {
    parseTime(updatedAt);
  } catch (e) {
    if (e instanceof ReviewCtlError)
      throw new ReviewRequestError(`live PR updatedAt is invalid for ${url}`);
    throw e;
  }
  const author = payload.author || {};
  const repository = payload.repository || {};
  if (repository.nameWithOwner !== m.groups.repository)
    throw new ReviewRequestError(`live PR repository is invalid for ${url}`);
  return {
    schema_version: SCHEMA_VERSION,
    repository: m.groups.repository,
    pr_number: Number(m.groups.number),
    url: payload.url,
    reviewer: login,
    author: author.login ?? null,
    title: payload.title ?? null,
    is_draft: payload.isDraft ?? null,
    base_sha: baseSha,
    head_sha: headSha,
    pr_updated_at: updatedAt,
  };
}

const DAY_MS = 86_400_000;
const isoDate = (ms: number) => new Date(ms).toISOString().slice(0, 10);

type Matcher = (payload: Obj, login: string) => Obj | null;

function fetchSearchRange(
  login: string,
  qualifier: string,
  match: Matcher,
  from: number,
  to: number,
): Obj[] {
  const query = `org:${org()} is:pr is:open archived:false ${qualifier}:${login} created:${isoDate(from)}..${isoDate(to)}`;
  const first = graphqlSearch(query);
  const issueCount = first.issueCount;
  if (!Number.isInteger(issueCount) || issueCount < 0)
    throw new ReviewRequestError("GraphQL search issueCount is invalid");
  if (issueCount > GRAPHQL_SEARCH_MAX) {
    if (from >= to)
      throw new ReviewRequestError(
        `GraphQL search exceeds ${GRAPHQL_SEARCH_MAX} results on ${isoDate(from)}`,
      );
    const mid = from + Math.floor((to - from) / DAY_MS / 2) * DAY_MS;
    return [
      ...fetchSearchRange(login, qualifier, match, from, mid),
      ...fetchSearchRange(login, qualifier, match, mid + DAY_MS, to),
    ];
  }
  const requests: Obj[] = [];
  let page = first;
  for (;;) {
    const { nodes, pageInfo } = page;
    if (
      !Array.isArray(nodes) ||
      typeof pageInfo !== "object" ||
      pageInfo === null ||
      Array.isArray(pageInfo)
    )
      throw new ReviewRequestError("GraphQL search page is invalid");
    for (const node of nodes) {
      if (
        typeof node !== "object" ||
        node === null ||
        Array.isArray(node) ||
        !Object.keys(node).length
      )
        throw new ReviewRequestError("GraphQL search returned a non-PR node");
      const request = match(node, login);
      if (request !== null) requests.push(request);
    }
    const { hasNextPage, endCursor } = pageInfo;
    if (hasNextPage === false) break;
    if (hasNextPage !== true || typeof endCursor !== "string" || !endCursor)
      throw new ReviewRequestError("GraphQL search cursor is invalid");
    page = graphqlSearch(query, endCursor);
  }
  return requests;
}

function fetchCandidates(login: string, qualifier: string, match: Matcher): Obj[] {
  const today = Date.parse(new Date().toISOString().slice(0, 10));
  const requests = fetchSearchRange(login, qualifier, match, Date.UTC(2008, 0, 1), today);
  return dedupeByUrl(requests);
}

/** A PR updated while the date-sliced search pages through lands in two slices: keep its latest observation. */
export function dedupeByUrl(requests: Obj[]): Obj[] {
  const unique = new Map<string, Obj>();
  for (const r of requests) {
    const prev = unique.get(r.url);
    if (!prev || String(r.pr_updated_at ?? "") > String(prev.pr_updated_at ?? "")) unique.set(r.url, r);
  }
  return [...unique.values()].sort((a, b) => (a.url < b.url ? -1 : a.url > b.url ? 1 : 0));
}

function syncLedger(): void {
  const apply = prefetchSync(readLedger(DEFAULT_LEDGER));
  const events = withLedgerLock(DEFAULT_LEDGER, () => {
    const rows = readLedger(DEFAULT_LEDGER);
    const out = apply(rows);
    writeLedger(DEFAULT_LEDGER, rows);
    return [...out, { event: "SYNC_COMPLETE", records: rows.length }];
  });
  for (const event of events) printJson({ ...event, source: "ledger" });
}

const metadata = (request: Obj, observedAt: string): Obj => ({
  active: true,
  reviewer: request.reviewer,
  observed_at: observedAt,
  base_sha: request.base_sha,
  head_sha: request.head_sha,
  pr_updated_at: request.pr_updated_at,
});

export function compactRequest(row: Obj): Obj {
  const live = row.live || {};
  const request = row.review_request;
  return {
    schema_version: SCHEMA_VERSION,
    repository: row.repository,
    pr_number: row.pr_number,
    url: row.url,
    reviewer: request.reviewer,
    author: live.author?.login ?? null,
    title: live.title ?? null,
    is_draft: live.isDraft ?? null,
    base_sha: request.base_sha,
    head_sha: request.head_sha,
    pr_updated_at: request.pr_updated_at,
  };
}

export function syncDirectRequests(
  current: Obj[],
  dismissed: Obj[],
  login: string,
  ledger = DEFAULT_LEDGER,
  view = ghView,
): [Obj[], number, string[]] {
  const observedAt = timestamp();
  const currentByUrl = new Map(current.map((r) => [r.url as string, r]));
  const dismissedUrls = dismissed.map((r) => r.url as string).filter((u) => !currentByUrl.has(u));
  const existing = withLedgerLock(
    ledger,
    () => new Map(readLedger(ledger).map((r) => [r.url as string, r])),
  );
  // The search already saw the push: refresh these rows now, else the queue reviews the old head and then the new one again.
  const refreshed = new Map<string, Obj>();
  for (const [url, request] of currentByUrl) {
    if (existing.get(url)?.status !== "closed" && !behindRequest(existing.get(url), request)) continue;
    try {
      refreshed.set(url, view(url));
    } catch (e) {
      if (!(e instanceof ReviewCtlError)) throw e; // the full-ledger refresh retries it
    }
  }
  const liveAdditions = new Map<string, Obj>();
  const failures: string[] = [];
  const candidates = [...currentByUrl.keys(), ...dismissedUrls];
  for (const url of candidates.filter((u) => !existing.has(u)).sort()) {
    let live: Obj;
    try {
      live = view(url);
    } catch (e) {
      if (!(e instanceof ReviewCtlError)) throw e;
      failures.push(`${url}: ${e.message}`);
      continue;
    }
    if (live.state !== "OPEN" || live.url !== url) {
      failures.push(`${url}: no longer an open matching PR`);
      continue;
    }
    liveAdditions.set(url, live);
  }
  return withLedgerLock(ledger, () => {
    const events: Obj[] = [];
    let added = 0;
    const rows = readLedger(ledger);
    const byUrl = new Map(rows.map((r) => [r.url as string, r]));
    const refresh = (row: Obj) => {
      const live = refreshed.get(row.url);
      if (live && ACTIVE_STATUSES.has(row.status) && behindRequest(row, { head_sha: live.headRefOid })) events.push(...syncRows([row], row.url, () => live));
    };
    for (const [url, request] of currentByUrl) {
      let row = byUrl.get(url);
      if (row && (beforeVerdict(row, request) || row.delivery?.merge || row.live?.state === "MERGED" || row.status === "merged")) continue;
      const reopened = row?.status === "closed";
      if (reopened && row) {
        const live = refreshed.get(url);
        if (live?.state !== "OPEN" || live.url !== url || live.headRefOid !== request.head_sha ||
            live.baseRefOid !== request.base_sha || Date.parse(live.updatedAt) < Date.parse(row.live?.updatedAt ?? "") ||
            !live.reviewRequests?.some((r: Obj) => r.login?.toLowerCase() === login.toLowerCase())) continue;
        applyRequestedLive(row, live);
        events.push({ event: "REOPENED", url });
      }
      if (row && judgeDirect(row, login, observedAt)) events.push({ event: "JUDGED_DIRECT", url });
      let ledgerAction = "existing";
      if (!row) {
        // A PR that failed its live check is retried next run; it must not block the other requests.
        const live = liveAdditions.get(url);
        if (!live) continue;
        row = newRow(url, 50);
        row.intake = {
          mode: "direct-personal-review-request",
          reason: `GitHub directly requested review from ${login}`,
          observed_at: observedAt,
          base_sha: live.baseRefOid,
          head_sha: live.headRefOid,
          pr_updated_at: live.updatedAt,
        };
        judgeDirect(row, login, observedAt);
        applyLive(row, live);
        rows.push(row);
        byUrl.set(url, row);
        ledgerAction = "added";
        added++;
      }
      const previous = row.review_request;
      const meta = metadata(request, observedAt);
      let event: string;
      if (!!isBlank(previous) || !!isBlank(previous.active)) event = "REQUEST_ADDED";
      else if (reopened || verdictSince(row, previous.observed_at)) event = "REQUEST_READDED";
      else if (
        ["reviewer", "base_sha", "head_sha", "pr_updated_at"].some(
          (f) => !sameValue(previous[f], meta[f]),
        )
      )
        event = "REQUEST_UPDATED";
      // GitHub drops my request when I review, so listed again after my verdict means re-requested, even if no sync saw the gap.
      else if (statusOnRequest(row, previous.observed_at) !== row.status) event = "REQUEST_READDED";
      // An unchanged request leaves its observed_at alone; rewriting it every run made sync-ledger skip the row as concurrently modified.
      else {
        refresh(row);
        continue;
      }
      // observed_at is the queue's human-event trigger: activity on the same head must not re-run a review.
      if (event === "REQUEST_UPDATED" && sameValue(previous.head_sha, meta.head_sha) && sameValue(previous.reviewer, meta.reviewer))
        meta.observed_at = previous.observed_at;
      // Still listed with no verdict of mine since the last sighting is the same request, not a new human event.
      if (!reopened && event === "REQUEST_READDED" && sameValue(previous.head_sha, meta.head_sha) && !verdictSince(row, previous.observed_at))
        meta.observed_at = previous.observed_at;
      row.review_request = meta;
      if (!reopened && ledgerAction === "existing" && meta.observed_at !== previous?.observed_at && row.live?.state === "OPEN" && ACTIVE_STATUSES.has(row.status) && !row.delivery?.merge) {
        beginReviewRequest(row);
      }
      if (meta.observed_at !== previous?.observed_at) row.status = statusOnRequest(row, meta.observed_at);
      if (judgeDirect(row, login, observedAt)) events.push({ event: "JUDGED_DIRECT", url });
      events.push({ event, ledger_action: ledgerAction, ...compactRequest(row) });
      refresh(row);
    }
    for (const url of dismissedUrls) {
      if (byUrl.has(url)) continue;
      const live = liveAdditions.get(url);
      if (!live) continue;
      const row = newRow(url, 50);
      row.intake = {
        mode: "dismissed-own-review",
        reason: `GitHub dismissed the latest review by ${login}`,
        observed_at: observedAt,
        base_sha: live.baseRefOid,
        head_sha: live.headRefOid,
        pr_updated_at: live.updatedAt,
      };
      applyLive(row, live);
      rows.push(row);
      byUrl.set(url, row);
      added++;
      events.push({ event: "DISMISSED_REVIEW_ADDED", ledger_action: "added", url, reviewer: login });
    }
    for (const row of rows) {
      const previous = row.review_request;
      if (row.status === "closed" || row.live?.state === "MERGED" || row.delivery?.merge || !!isBlank(previous) || !!isBlank(previous.active) || currentByUrl.has(row.url)) continue;
      row.review_request = { ...previous, active: false, observed_at: observedAt };
      events.push({ event: "REQUEST_REMOVED", ledger_action: "retained", ...compactRequest(row) });
    }
    writeLedger(ledger, rows);
    return [events, added, failures] as [Obj[], number, string[]];
  });
}

export const directRequestsEnabled = (cfg = localConfig()) => cfg.direct_requests !== false;

function syncDirect(): string[] {
  // direct_requests = false: another reviewer (e.g. a remote ledger) owns this login's direct requests.
  if (!directRequestsEnabled()) {
    printJson({ event: "SYNC_COMPLETE", direct_requests: "disabled", observed_at: timestamp(), source: "direct_review_requests" });
    return [];
  }
  try {
    const login = activeLogin();
    const current = fetchCandidates(login, "review-requested", directRequest);
    const dismissed = fetchCandidates(login, "reviewed-by", dismissedReview);
    const [events, added, failures] = syncDirectRequests(current, dismissed, login);
    for (const event of events) printJson({ ...event, source: "direct_review_requests" });
    for (const failure of failures)
      printJson({ event: "REQUEST_DEFERRED", error: failure, source: "direct_review_requests" });
    printJson({
      direct_request_count: current.length,
      dismissed_review_count: dismissed.length,
      ledger_added_count: added,
      event: "SYNC_COMPLETE",
      observed_at: timestamp(),
      reviewer: login,
      source: "direct_review_requests",
      state: DEFAULT_LEDGER,
    });
    return failures;
  } catch (e) {
    if (!(e instanceof ReviewCtlError) && !(e instanceof ReviewRequestError)) throw e;
    return [`direct requests: ${e.message}`];
  }
}

function syncLedgerSafely(): string[] {
  try {
    syncLedger();
    return [];
  } catch (e) {
    if (!(e instanceof ReviewCtlError) && !(e instanceof ReviewRequestError)) throw e;
    return [`ledger: ${e.message}`];
  }
}

function raiseErrors(errors: string[]): void {
  if (errors.length) throw new ReviewRequestError(errors.join("; "));
}

type Args = { login?: string };

const PROGRAM: Program<Args> = {
  prog: "review-requests",
  commands: {
    // Direct requests run as their own frequent job so the slow full-ledger refresh never delays a new request.
    "sync-direct": { run: () => raiseErrors(syncDirect()) },
    "sync-ledger": { run: () => raiseErrors(syncLedgerSafely()) },
    sync: { run: () => raiseErrors([...syncDirect(), ...syncLedgerSafely()]) },
    // Same individual-only filter as mine (team requests excluded), for another login; read-only.
    direct: {
      positionals: [{ name: "login" }],
      run: ({ login }) => {
        for (const c of fetchCandidates(login!, "review-requested", directRequest))
          printJson({ url: c.url, title: c.title, author: c.author, updatedAt: c.pr_updated_at });
      },
    },
    list: {
      run: () => {
        for (const row of readLedger(DEFAULT_LEDGER))
          if (!isBlank(row.review_request?.active)) printJson(compactRequest(row));
      },
    },
  },
};

/** The ledger's last look at a known row predates the head GitHub now lists the request on. */
export const behindRequest = (row: Record<string, any> | undefined, request: Record<string, any>): boolean =>
  !!row?.live?.headRefOid && !!request.head_sha && row.live.headRefOid !== request.head_sha;

/** The search read this PR before my latest verdict on it: the request it lists is the one that verdict answered. */
export function beforeVerdict(row: Record<string, any>, request: Record<string, any>): boolean {
  const read = Date.parse(String(request.pr_updated_at ?? ""));
  return [row.change_request?.submitted_at, row.approval?.approved_at].some((v) => Date.parse(String(v ?? "")) > read);
}

/** Whether a verdict of mine was written after `since`: GitHub drops my request on review, so only then is a listed request a re-request. */
export function verdictSince(row: Record<string, any>, since: unknown): boolean {
  const t = Date.parse(String(since ?? ""));
  if (!Number.isFinite(t)) return true;
  return [row.change_request?.submitted_at, row.approval?.approved_at].some((v) => Date.parse(String(v ?? "")) > t);
}

/** The status of a row GitHub lists me on since `requestedAt`: a verdict reopens for review, a dismissal older than the request goes back to the judge. */
export function statusOnRequest(row: Record<string, any>, requestedAt: unknown): string {
  const requestedAfter = Date.parse(String(requestedAt ?? "")) > Date.parse(String(row.relevance?.at ?? ""));
  return rejudge(reopenOnRequest(row.status), requestedAfter);
}

const UNJUDGED = new Set(["candidate", "queued", "dismissed"]);
/** GitHub requests me by login, which judge.md already settles as mine: record that judgment without a run, also over an earlier dismissal. Team requests stay with the judge. */
export function judgeDirect(row: Record<string, any>, login: string, at: string): boolean {
  if (row.relevance?.verdict === "relevant" || !UNJUDGED.has(row.status)) return false;
  row.relevance = { verdict: "relevant", reason: `GitHub requests ${login} by login`, by: "rule", at };
  row.status = judge("candidate", true);
  return true;
}

export const main = (argv: string[]): number =>
  runProgram(PROGRAM, argv, [ReviewRequestError, ReviewCtlError]);

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
