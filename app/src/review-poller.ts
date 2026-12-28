#!/usr/bin/env bun
// Poll open PRs in configured review scopes via GraphQL and trigger ledger review on new heads.
import * as store from "./lib/store.ts";
import { canRestoreScope } from "./intakectl.ts";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CODE_ROOT, STATE_ROOT } from "./lib/paths.ts";
import { assertOrgReadable, ORG_PROBE } from "./lib/org-readable.ts";
import { CONFIG_TOML, escapeRe, localConfig, org } from "./lib/org.ts";
import {
  exec,
  stableStringify,
} from "./lib/util.ts";

export const OVERLAP_MS = 5 * 60 * 1000;
export const MIN_REMAINING = 500;
export const FULL_SWEEP_MS = 6 * 60 * 60 * 1000;
const SOURCE = "review-poller";
export const QUERY = `
query($q: String!, $cursor: String) {
  rateLimit { cost remaining }
  search(query: $q, type: ISSUE, first: 100, after: $cursor) {
    nodes { ... on PullRequest { url headRefOid author { login } } }
    pageInfo { endCursor hasNextPage }
  }
}
`;
export type Scope = { name: string; repo?: string; repos?: string[]; authors?: string[]; exclude_authors?: string[]; exclude_reviewers?: string[]; exclude_repos?: string[]; exclude_repo_patterns?: string[]; title?: string; claim_reviewed?: boolean; review_required?: boolean; all?: boolean; owned?: boolean; stale_hours?: number; max_age_days?: number; created_after?: string };
export class PollerExit extends Error {}
// Per-process GraphQL usage so each poll line shows its own cost.
export const graphqlUsage = { cost: 0, remaining: null as number | null };
export type Gh = (args: string[]) => string;
export type Enqueue = (url: string, scope: string) => boolean;

export function loadScopes(config: Record<string, any>, root = CODE_ROOT, orgName = org(), where = CONFIG_TOML): Scope[] {
  const scopes: Scope[] = config.scopes ?? [];
  if (!scopes.length) throw new PollerExit(`${where}: scopes is empty`);
  for (const s of scopes) {
    // review_required alone selects every org PR that branch rules block on a review.
    if (s.authors?.length && s.repo) throw new PollerExit(`${where}: scope ${s.name} needs exactly one of authors or repo`);
    // stale_hours alone selects every org PR nobody has touched for that long.
    // all alone selects every open org PR, whoever authored it (bots included).
    if (!s.authors?.length && !s.repo && !s.review_required && !s.stale_hours && !s.all)
      throw new PollerExit(`${where}: scope ${s.name} needs authors, repo, review_required, stale_hours or all`);
    if (s.repo && !s.repo.startsWith(`${orgName}/`))
      throw new PollerExit(`${where}: scope ${s.name} repo must be under ${orgName}`);
    if (s.repos?.length && (!s.authors?.length || !s.repos.every((r) => r.startsWith(`${orgName}/`))))
      throw new PollerExit(`${where}: scope ${s.name} repos needs authors and ${orgName} repos`);
    if (s.stale_hours !== undefined && !(Number.isInteger(s.stale_hours) && s.stale_hours > 0))
      throw new PollerExit(`${where}: scope ${s.name} stale_hours must be a positive integer`);
    if (s.max_age_days !== undefined && !(Number.isInteger(s.max_age_days) && s.max_age_days > 0 && !s.stale_hours))
      throw new PollerExit(`${where}: scope ${s.name} max_age_days must be a positive integer without stale_hours`);
    if (s.created_after !== undefined && !(typeof s.created_after === "string" &&
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(Z|[+-]\d{2}:\d{2})$/.test(s.created_after) && !Number.isNaN(Date.parse(s.created_after))))
      throw new PollerExit(`${where}: scope ${s.name} created_after must be a quoted ISO 8601 date-time with a time zone`);
    if (s.title !== undefined && (!s.title.trim() || s.title.includes('"')))
      throw new PollerExit(`${where}: scope ${s.name} title must be non-empty without double quotes`);
    s.exclude_authors = [...(config.exclude_authors ?? []), ...(s.exclude_authors ?? [])];
    // PRs that request or already carry a review from these logins belong to another reviewer (e.g. a remote ledger).
    // claim_reviewed: this scope's PRs belong to this ledger even when they request those logins, so skip the global list.
    s.exclude_reviewers = [...(s.claim_reviewed ? [] : (config.exclude_reviewers ?? [])), ...(s.exclude_reviewers ?? [])];
    s.exclude_repos = [...(config.exclude_repos ?? []), ...(s.exclude_repos ?? [])];
    if (!s.exclude_repos.every((r) => r.startsWith(`${orgName}/`)))
      throw new PollerExit(`${where}: scope ${s.name} exclude_repos must be under ${orgName}`);
    if (!(s.exclude_repo_patterns ?? []).every((p) => p.startsWith(`${orgName}/`) && p.length > orgName.length + 1))
      throw new PollerExit(`${where}: scope ${s.name} exclude_repo_patterns must be under ${orgName}`);
  }
  return scopes;
}

export function qualifier(s: Scope, orgName = org(), now = new Date()): string {
  let base: string;
  if (s.repo) base = `repo:${s.repo}`;
  else {
    const where = s.repos?.length ? s.repos.map((r) => `repo:${r}`).join(" ") : `org:${orgName}`;
    base = [where, ...(s.authors ?? []).map((a) => `author:${a}`)].join(" ");
  }
  if (s.review_required) base += " review:required";
  if (s.title) base += ` in:title "${s.title}"`;
  // stale_hours: only ready PRs nobody has touched for that long (fetchOpenPrs searches these on every poll).
  if (s.stale_hours) base += " draft:false";
  if (s.stale_hours) base += ` updated:<${new Date(now.getTime() - s.stale_hours * 3_600_000).toISOString().slice(0, 19)}Z`;
  // max_age_days: skip long-abandoned PRs (e.g. old bulk changes) on full sweeps.
  if (s.max_age_days) base += ` updated:>=${new Date(now.getTime() - s.max_age_days * 86_400_000).toISOString().slice(0, 10)}`;
  // created_after: skip the backlog that was already open when the scope was added.
  if (s.created_after) base += ` created:>=${new Date(s.created_after).toISOString().slice(0, 19)}Z`;
  return [
    base,
    ...(s.exclude_authors ?? []).map((a) => `-author:${a}`),
    ...(s.exclude_repos ?? []).map((r) => `-repo:${r}`),
    ...(s.exclude_reviewers ?? []).flatMap((r) => [`-review-requested:${r}`, `-reviewed-by:${r}`]),
  ].join(" ");
}

const runGh: Gh = (args) => {
  const r = exec(["gh", ...args], { timeoutMs: 60_000 });
  if (r.code !== 0) throw new Error(`gh ${args.slice(0, 2).join(" ")} failed: ${r.stderr || (r.timedOut ? "timeout" : "")}`);
  return r.stdout;
};

export function fetchScope(q: string, since: string | null, gh: Gh = runGh, orgName = org()): Map<string, string> {
  const urlRe = new RegExp(`^https://github\\.com/${escapeRe(orgName)}/[^/]+/pull/[1-9][0-9]*$`);
  const query = `${q} is:pr is:open archived:false` + (since ? ` updated:>=${since}` : "");
  const heads = new Map<string, string>();
  let cursor: string | null = null;
  for (;;) {
    const args = ["api", "graphql", "-f", `query=${QUERY}`, "-f", `q=${query}`];
    if (cursor) args.push("-f", `cursor=${cursor}`);
    const data = JSON.parse(gh(args)).data;
    graphqlUsage.cost += data.rateLimit.cost ?? 0;
    graphqlUsage.remaining = data.rateLimit.remaining;
    if (data.rateLimit.remaining < MIN_REMAINING) throw new PollerExit("GraphQL rate limit low; skipping until next poll");
    for (const n of data.search.nodes) if (n && urlRe.test(n.url ?? "")) heads.set(n.url, n.headRefOid);
    if (!data.search.pageInfo.hasNextPage) return heads;
    cursor = data.search.pageInfo.endCursor;
  }
}

// Globs (`*` only) filtered after search: GitHub caps a search query at 256 chars, so long -repo: lists do not fit.
export { repoExcluder } from "../../packages/core/src/review-target.ts";
import { repoExcluder } from "../../packages/core/src/review-target.ts";
import { OWNED_REASON } from "../../packages/core/src/review-request.ts";

/** {url: [head, scope]} for open org PRs (drafts included); earlier scopes win. */
export function fetchOpenPrs(scopes: Scope[], since: string | null, gh: Gh = runGh, orgName = org()): Map<string, [string, string]> {
  const found = new Map<string, [string, string]>();
  for (const s of scopes) {
    const excluded = repoExcluder(s.exclude_repo_patterns);
    // A stale PR is by definition not updated since the last poll, so its scope ignores the incremental cursor.
    for (const [url, head] of fetchScope(qualifier(s, orgName), s.stale_hours ? null : since, gh, orgName))
      if (!found.has(url) && !excluded(url)) found.set(url, [head, s.name]);
  }
  return found;
}

/** owned: a PR in this scope is mine to review by configuration, so it is judged relevant without a judge run. */
const runOwn = (root: string): Own => (url, scope) =>
  exec(["bun", join(root, "app/src/reviewctl/cli.ts"), "judge", url, "--verdict", "relevant",
    "--reason", `${OWNED_REASON} ${scope}`], { cwd: root, timeoutMs: 60_000 }).code === 0;
export type Own = (url: string, scope: string) => boolean;

const runEnqueue = (root: string): Enqueue => (url, scope) =>
  exec(["bun", join(root, "app/src/intakectl.ts"), "add", url, "--priority", "50",
    "--reason", `PR in review scope ${scope} detected by review poller`,
    "--source", SOURCE, "--scope", scope, "--execute"], { cwd: root, timeoutMs: 120_000 }).code === 0;

const isoUtc = (d: Date) => d.toISOString().replace("Z", "+00:00");
const sinceStamp = (cursor: string) =>
  new Date(Date.parse(cursor.trim().replace(/(\.\d{3})\d+/, "$1")) - OVERLAP_MS).toISOString().replace(/\.\d{3}Z$/, "Z");

type Listed = { url: string; status: string; intake?: { source?: string; scope?: string }; relevance?: { verdict?: string } };
const needsJudgment = (row?: Listed) => !row || row.status === "candidate" ||
  (row.status === "queued" && row.relevance?.verdict !== "relevant");

export type PollOpts = { root?: string; dryRun?: boolean; full?: boolean; gh?: Gh; enqueue?: Enqueue; own?: Own; now?: Date; config?: Record<string, any>; orgName?: string };

export function poll(opts: PollOpts = {}): string {
  const root = opts.root ?? STATE_ROOT;
  const code = opts.root ?? CODE_ROOT;
  const state = join(root, "poller_heads");
  const cursor = join(root, "poller_last_poll");
  const sweep = join(root, "poller_last_full_sweep");
  const orgName = opts.orgName ?? org();
  const previous = store.map<string>(state);
  const started = opts.now ?? new Date();
  const lastFull = store.hasDoc(sweep) ? Date.parse(store.doc(sweep, "").trim().replace(/(\.\d{3})\d+/, "$1")) : NaN;
  // Full sweeps catch PRs never updated since a scope was added or the poller was down.
  const full = opts.full || opts.dryRun || !store.hasDoc(cursor) || !(started.getTime() - lastFull < FULL_SWEEP_MS);
  const since = full ? null : sinceStamp(store.doc(cursor, ""));
  const config = opts.config ?? localConfig(join(code, "config/config.toml"));
  const scopes = loadScopes(config, code, orgName, join(code, "config/config.toml"));
  const current = fetchOpenPrs(scopes, since, opts.gh, orgName);
  // Throwing here keeps both cursors, so the first poll after access returns covers the whole outage.
  if (!current.size) assertOrgReadable(JSON.parse((opts.gh ?? runGh)(["api", "graphql", "-f", `query=${ORG_PROBE}`, "-f", `o=${orgName}`])));
  const heads = (skip = new Set<string>()) =>
    Object.fromEntries([...current].filter(([u]) => !skip.has(u)).map(([u, [h]]) => [u, h]));
  const owned = new Set(scopes.filter((s) => s.owned).map((s) => s.name));
  const everyone = new Set(scopes.filter(s => s.owned && s.all).map(s => s.name));
  const listed = new Map(store.rows<Listed>(join(root, "pull_requests")).map(r => [r.url, r]));
  // Reopening changes updatedAt, not necessarily the head. A crash between intake and
  // judgment also leaves a listed row that needs work even during a full sweep.
  const changed = [...current].filter(([u, [h, scope]]) => {
    const row = listed.get(u);
    if (row?.status === "dismissed") return everyone.has(scope) && canRestoreScope(row, scope, root);
    if (owned.has(scope) && row && (row.status === "closed" || needsJudgment(row) ||
        (row.status === "queued" && row.intake?.source === SOURCE && row.intake.scope !== scope))) return true;
    return full ? !row : previous[u] !== h;
  }).map(([u]) => u);
  if (opts.dryRun)
    return JSON.stringify({ open: current.size, changed: Object.fromEntries(changed.map((u) => [u, current.get(u)![1]])) }, null, 2);
  const enqueue = opts.enqueue ?? runEnqueue(code);
  const own = opts.own ?? runOwn(code);
  const queued = changed.filter(u => {
    const scope = current.get(u)![1];
    const row = listed.get(u);
    if (!enqueue(u, scope)) return false;
    if (!owned.has(scope)) return true;
    // Reopening can restore a prior judgment or a settled approval.
    const currentRow = row?.status === "closed" || row?.status === "dismissed"
      ? store.rows<Listed>(join(root, "pull_requests")).find(r => r.url === u) : row;
    if (currentRow?.status === "closed" || currentRow?.status === "dismissed") return false;
    return !needsJudgment(currentRow) || own(u, scope);
  });
  // Failed intakes stay out of state so the next poll retries them.
  const failed = new Set(changed.filter((u) => !queued.includes(u)));
  store.setMap(state, { ...previous, ...heads(failed) });
  if (!failed.size) {
    store.setDoc(cursor, isoUtc(started));
    if (full) store.setDoc(sweep, isoUtc(started));
  }
  // Worker dispatch, retries and concurrency live in reviewctl serve (app/src/queue.ts).
  return stableStringify({ full, open: current.size, queued });
}

export function main(argv: string[]): number {
  const unknown = argv.filter((a) => a !== "--dry-run" && a !== "--full");
  if (unknown.length) {
    console.error(`usage: review-poller.ts [--dry-run] [--full]\nreview-poller.ts: error: unrecognized arguments: ${unknown.join(" ")}`);
    return 2;
  }
  try {
    const t0 = Date.now();
    const result = JSON.parse(poll({ dryRun: argv.includes("--dry-run"), full: argv.includes("--full") }));
    console.log(stableStringify({ ...result, at: new Date(t0).toISOString(), duration_ms: Date.now() - t0, graphql_cost: graphqlUsage.cost, graphql_remaining: graphqlUsage.remaining }));
    return 0;
  } catch (e) {
    if (e instanceof PollerExit) {
      console.error(e.message);
      return 1;
    }
    throw e;
  }
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
