#!/usr/bin/env bun
// Poll open PRs in configured review scopes via GraphQL and trigger ledger review on new heads.
import * as store from "./lib/store.ts";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { CONFIG_TOML, escapeRe, localConfig, org } from "./lib/org.ts";
import {
  exec,
  stableStringify,
} from "./lib/util.ts";

export const ROOT = resolve(import.meta.dir, "../..");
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
// pending_check scopes read the check on the head in the same search page, so no per-PR request is made.
export const CHECK_QUERY = `
query($q: String!, $cursor: String, $app: Int!, $check: String!) {
  rateLimit { cost remaining }
  search(query: $q, type: ISSUE, first: 50, after: $cursor) {
    nodes { ... on PullRequest { url headRefOid author { login }
      commits(last: 1) { nodes { commit { checkSuites(first: 5, filterBy: { appId: $app }) {
        nodes { checkRuns(first: 5, filterBy: { checkName: $check }) { nodes { conclusion } } } } } } } } }
    pageInfo { endCursor hasNextPage }
  }
}
`;
export type PendingCheck = { name: string; appId: number };

export type Scope = { name: string; profile: string; repo?: string; repos?: string[]; authors?: string[]; exclude_authors?: string[]; exclude_reviewers?: string[]; exclude_repos?: string[]; exclude_repo_patterns?: string[]; include_repo_patterns?: string[]; title?: string; claim_reviewed?: boolean; review_required?: boolean; pending_check?: string; pending_check_app_id?: number; stale_hours?: number; max_age_days?: number };
export class PollerExit extends Error {}
// Per-process GraphQL usage so each poll line shows its own cost.
export const graphqlUsage = { cost: 0, remaining: null as number | null };
export type Gh = (args: string[]) => string;
export type Enqueue = (url: string, scope: string) => boolean;

export function loadScopes(config: Record<string, any>, root = ROOT, orgName = org(), where = CONFIG_TOML): Scope[] {
  const scopes: Scope[] = config.scopes ?? [];
  if (!scopes.length) throw new PollerExit(`${where}: scopes is empty`);
  for (const s of scopes) {
    if (!existsSync(join(root, s.profile))) throw new PollerExit(`${where}: scope ${s.name} profile not found`);
    // review_required alone selects every org PR that branch rules block on a review.
    if (!!s.pending_check !== Number.isInteger(s.pending_check_app_id))
      throw new PollerExit(`${where}: scope ${s.name} pending_check needs pending_check_app_id`);
    if (s.authors?.length && s.repo) throw new PollerExit(`${where}: scope ${s.name} needs exactly one of authors or repo`);
    // stale_hours alone selects every org PR nobody has touched for that long.
    if (!s.authors?.length && !s.repo && !s.review_required && !s.stale_hours && !s.pending_check)
      throw new PollerExit(`${where}: scope ${s.name} needs authors, repo, review_required, stale_hours or pending_check`);
    if (s.repo && !s.repo.startsWith(`${orgName}/`))
      throw new PollerExit(`${where}: scope ${s.name} repo must be under ${orgName}`);
    if (s.repos?.length && (!s.authors?.length || !s.repos.every((r) => r.startsWith(`${orgName}/`))))
      throw new PollerExit(`${where}: scope ${s.name} repos needs authors and ${orgName} repos`);
    if (s.stale_hours !== undefined && !(Number.isInteger(s.stale_hours) && s.stale_hours > 0))
      throw new PollerExit(`${where}: scope ${s.name} stale_hours must be a positive integer`);
    if (s.max_age_days !== undefined && !(Number.isInteger(s.max_age_days) && s.max_age_days > 0 && !s.stale_hours))
      throw new PollerExit(`${where}: scope ${s.name} max_age_days must be a positive integer without stale_hours`);
    if (s.title !== undefined && (!s.title.trim() || s.title.includes('"')))
      throw new PollerExit(`${where}: scope ${s.name} title must be non-empty without double quotes`);
    s.exclude_authors = [...(config.exclude_authors ?? []), ...(s.exclude_authors ?? [])];
    // PRs that request or already carry a review from these logins belong to another reviewer (e.g. a remote ledger).
    // claim_reviewed: this scope's PRs belong to this ledger even when they request those logins, so skip the global list.
    s.exclude_reviewers = [...(s.claim_reviewed ? [] : (config.exclude_reviewers ?? [])), ...(s.exclude_reviewers ?? [])];
    s.exclude_repos = [...(config.exclude_repos ?? []), ...(s.exclude_repos ?? [])];
    if (!s.exclude_repos.every((r) => r.startsWith(`${orgName}/`)))
      throw new PollerExit(`${where}: scope ${s.name} exclude_repos must be under ${orgName}`);
    if (!(s.include_repo_patterns ?? []).every((p) => p.startsWith(`${orgName}/`) && p.length > orgName.length + 1))
      throw new PollerExit(`${where}: scope ${s.name} include_repo_patterns must be under ${orgName}`);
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
  // pending_check: approved on GitHub but the named check still blocks (validate-pr-review-app wants a second approval).
  if (s.pending_check) base += " review:approved draft:false";
  if (s.title) base += ` in:title "${s.title}"`;
  // stale_hours: only ready PRs nobody has touched for that long (fetchOpenPrs searches these on every poll).
  if (s.stale_hours) base += " draft:false";
  if (s.stale_hours) base += ` updated:<${new Date(now.getTime() - s.stale_hours * 3_600_000).toISOString().slice(0, 19)}Z`;
  // max_age_days: skip long-abandoned PRs (e.g. old bulk changes) on full sweeps.
  if (s.max_age_days) base += ` updated:>=${new Date(now.getTime() - s.max_age_days * 86_400_000).toISOString().slice(0, 10)}`;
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

export function fetchScope(q: string, since: string | null, gh: Gh = runGh, orgName = org(), check?: PendingCheck): Map<string, string> {
  const urlRe = new RegExp(`^https://github\\.com/${escapeRe(orgName)}/[^/]+/pull/[1-9][0-9]*$`);
  const query = `${q} is:pr is:open archived:false` + (since ? ` updated:>=${since}` : "");
  const heads = new Map<string, string>();
  let cursor: string | null = null;
  for (;;) {
    const args = check
      ? ["api", "graphql", "-f", `query=${CHECK_QUERY}`, "-f", `q=${query}`, "-F", `app=${check.appId}`, "-f", `check=${check.name}`]
      : ["api", "graphql", "-f", `query=${QUERY}`, "-f", `q=${query}`];
    if (cursor) args.push("-f", `cursor=${cursor}`);
    const data = JSON.parse(gh(args)).data;
    graphqlUsage.cost += data.rateLimit.cost ?? 0;
    graphqlUsage.remaining = data.rateLimit.remaining;
    if (data.rateLimit.remaining < MIN_REMAINING) throw new PollerExit("GraphQL rate limit low; skipping until next poll");
    for (const n of data.search.nodes) if (n && urlRe.test(n.url ?? "") && (!check || checkBlocks(n))) heads.set(n.url, n.headRefOid);
    if (!data.search.pageInfo.hasNextPage) return heads;
    cursor = data.search.pageInfo.endCursor;
  }
}

/** True when the head has the check and none of its runs succeeded; repos without the app are not ours to unblock. */
export function checkBlocks(node: any): boolean {
  const runs = (node.commits?.nodes?.[0]?.commit?.checkSuites?.nodes ?? []).flatMap((suite: any) => suite?.checkRuns?.nodes ?? []);
  return runs.length > 0 && !runs.some((r: any) => r?.conclusion === "SUCCESS");
}

// Globs (`*` only) filtered after search: GitHub caps a search query at 256 chars, so long -repo: lists do not fit.
export function repoExcluder(patterns: string[] = []): (url: string) => boolean {
  const res = patterns.map((p) => new RegExp(`^https://github\\.com/${p.split("*").map(escapeRe).join("[^/]*")}/pull/`, "i"));
  return (url) => res.some((re) => re.test(url));
}

/** {url: [head, scope]} for open org PRs (drafts included); earlier scopes win. */
export function fetchOpenPrs(scopes: Scope[], since: string | null, gh: Gh = runGh, orgName = org()): Map<string, [string, string]> {
  const found = new Map<string, [string, string]>();
  for (const s of scopes) {
    const excluded = repoExcluder(s.exclude_repo_patterns);
    // include_repo_patterns: keep only these repos, filtered after search for the same 256-char reason.
    const included = s.include_repo_patterns?.length ? repoExcluder(s.include_repo_patterns) : () => true;
    // A stale PR is by definition not updated since the last poll, so its scope ignores the incremental cursor.
    const check = s.pending_check ? { name: s.pending_check, appId: s.pending_check_app_id! } : undefined;
    for (const [url, head] of fetchScope(qualifier(s, orgName), s.stale_hours ? null : since, gh, orgName, check))
      if (!found.has(url) && !excluded(url) && included(url)) found.set(url, [head, s.name]);
  }
  return found;
}

// intakectl performs live validation; already-listed URLs exit 0 unchanged.
const runEnqueue = (root: string): Enqueue => (url, scope) =>
  exec(["bun", join(root, "app/src/intakectl.ts"), "add", url, "--priority", "50",
    "--reason", `PR in review scope ${scope} detected by review poller`,
    "--source", SOURCE, "--scope", scope, "--execute"], { cwd: root, timeoutMs: 120_000 }).code === 0;

const isoUtc = (d: Date) => d.toISOString().replace("Z", "+00:00");
const sinceStamp = (cursor: string) =>
  new Date(Date.parse(cursor.trim().replace(/(\.\d{3})\d+/, "$1")) - OVERLAP_MS).toISOString().replace(/\.\d{3}Z$/, "Z");

const ledgerUrls = (root: string): Set<string> => {
  const p = join(root, "pull_requests.jsonl");
  return new Set((store.readText(p) ?? "").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l).url));
};

export type PollOpts = { root?: string; dryRun?: boolean; full?: boolean; gh?: Gh; enqueue?: Enqueue; now?: Date; config?: Record<string, any>; orgName?: string };

export function poll(opts: PollOpts = {}): string {
  const root = opts.root ?? ROOT;
  const dir = join(root, "logs/review-poller");
  const state = join(dir, "heads.json");
  const cursor = join(dir, "last_poll.txt");
  const sweep = join(dir, "last_full_sweep.txt");
  const orgName = opts.orgName ?? org();
  mkdirSync(dir, { recursive: true });
  const previous: Record<string, string> = store.readJson(state, {});
  const started = opts.now ?? new Date();
  const lastFull = store.exists(sweep) ? Date.parse(store.readText(sweep)!.trim().replace(/(\.\d{3})\d+/, "$1")) : NaN;
  // Full sweeps catch PRs never updated since a scope was added or the poller was down.
  const full = opts.full || opts.dryRun || !store.exists(cursor) || !(started.getTime() - lastFull < FULL_SWEEP_MS);
  const since = full ? null : sinceStamp(store.readText(cursor)!);
  const config = opts.config ?? localConfig(join(root, "config/config.toml"));
  const scopes = loadScopes(config, root, orgName, join(root, "config/config.toml"));
  const current = fetchOpenPrs(scopes, since, opts.gh, orgName);
  const heads = (skip = new Set<string>()) =>
    Object.fromEntries([...current].filter(([u]) => !skip.has(u)).map(([u, [h]]) => [u, h]));
  const listed = full ? ledgerUrls(root) : new Set<string>();
  // intakectl is a no-op for listed URLs, so full sweeps only enqueue unlisted ones.
  const changed = [...current].filter(([u, [h]]) => (full ? !listed.has(u) : previous[u] !== h)).map(([u]) => u);
  if (opts.dryRun)
    return JSON.stringify({ open: current.size, changed: Object.fromEntries(changed.map((u) => [u, current.get(u)![1]])) }, null, 2);
  const enqueue = opts.enqueue ?? runEnqueue(root);
  const queued = changed.filter((u) => enqueue(u, current.get(u)![1]));
  // Failed intakes stay out of state so the next poll retries them.
  const failed = new Set(changed.filter((u) => !queued.includes(u)));
  store.writeJson(state, { ...previous, ...heads(failed) }, 2);
  if (!failed.size) {
    store.writeText(cursor, isoUtc(started));
    if (full) store.writeText(sweep, isoUtc(started));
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
