import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import * as store from "./lib/store.ts";
import { refreshOwnedScope } from "./intakectl.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { fetchOpenPrs, type Gh, repoExcluder, loadScopes, MIN_REMAINING, poll, PollerExit, qualifier } from "./review-poller.ts";

const ORG = "example-org";
const url = (n: number) => `https://github.com/${ORG}/repo/pull/${n}`;

function workspace() {
  const root = mkdtempSync(join(tmpdir(), "poller-"));
  return root;
}
const config = { exclude_authors: ["me"], scopes: [{ name: "team", repo: `${ORG}/repo` }] };

function fakeGh(pages: Record<string, [string, string][]>[], remaining = 5000): { gh: Gh; calls: string[][] } {
  const calls: string[][] = [];
  let i = 0;
  const gh: Gh = (args) => {
    calls.push(args);
    const page = pages[i++] ?? {};
    const nodes = Object.entries(page).flatMap(([, v]) => v.map(([u, h]) => ({ url: u, headRefOid: h })));
    return JSON.stringify({
      data: { rateLimit: { cost: 1, remaining }, search: { nodes: [...nodes, null, { url: "https://github.com/other/x/pull/1", headRefOid: "z" }], pageInfo: { hasNextPage: i < pages.length, endCursor: `c${i}` } } },
    });
  };
  return { gh, calls };
}

describe("repoExcluder", () => {
  it("matches repo globs and leaves other repos", () => {
    const ex = repoExcluder([`${ORG}/terraform-*`, `${ORG}/core-infra`]);
    expect(ex(`https://github.com/${ORG}/terraform-aws-ecr/pull/1`)).toBe(true);
    expect(ex(`https://github.com/${ORG}/core-infra/pull/2`)).toBe(true);
    expect(ex(`https://github.com/${ORG}/core-infra-x/pull/3`)).toBe(false);
    expect(ex(`https://github.com/${ORG}/web-app/pull/4`)).toBe(false);
  });
  it("lets a later scope take a PR an earlier scope excluded", () => {
    const scopes = loadScopes({ scopes: [
      { name: "a", authors: ["x"], exclude_repo_patterns: [`${ORG}/re*`] },
      { name: "b", repo: `${ORG}/repo` },
    ] }, workspace(), ORG, "cfg");
    const gh: Gh = () => fakeGh([{ a: [[url(1), "h1"]] }]).gh([]);
    expect([...fetchOpenPrs(scopes, null, gh, ORG)]).toEqual([[url(1), ["h1", "b"]]]);
  });
  it("rejects patterns outside the org", () => {
    expect(() => loadScopes({ scopes: [{ name: "a", authors: ["x"], exclude_repo_patterns: ["*"] }] }, workspace(), ORG, "cfg")).toThrow(PollerExit);
  });
});

describe("loadScopes", () => {
  it("validates and merges exclude_authors", () => {
    const root = workspace();
    const s = loadScopes(structuredClone(config), root, ORG, "cfg");
    expect(s[0].exclude_authors).toEqual(["me"]);
    expect(qualifier(s[0], ORG)).toBe(`repo:${ORG}/repo -author:me`);
  });
  it("excludes repositories", () => {
    const s = loadScopes({ ...structuredClone(config), exclude_repos: [`${ORG}/skip`] }, workspace(), ORG, "cfg");
    expect(qualifier(s[0], ORG)).toBe(`repo:${ORG}/repo -author:me -repo:${ORG}/skip`);
  });
  it("excludes PRs owned by another reviewer", () => {
    const s = loadScopes({ ...structuredClone(config), exclude_reviewers: ["bot"] }, workspace(), ORG, "cfg");
    expect(qualifier(s[0], ORG)).toBe(`repo:${ORG}/repo -author:me -review-requested:bot -reviewed-by:bot`);
  });
  it("lets a scope claim PRs requesting an excluded reviewer", () => {
    const c = structuredClone(config);
    (c.scopes[0] as { claim_reviewed?: boolean }).claim_reviewed = true;
    const s = loadScopes({ ...c, exclude_reviewers: ["bot"] }, workspace(), ORG, "cfg");
    expect(qualifier(s[0], ORG)).toBe(`repo:${ORG}/repo -author:me`);
  });
  it("selects review-required PRs across the org", () => {
    const s = loadScopes({ scopes: [{ name: "a", review_required: true }] }, workspace(), ORG, "cfg");
    expect(qualifier(s[0], ORG)).toBe(`org:${ORG} review:required`);
  });
  it("skips PRs untouched for max_age_days", () => {
    const s = loadScopes({ scopes: [{ name: "a", authors: ["bot"], max_age_days: 30 }] }, workspace(), ORG, "cfg");
    expect(qualifier(s[0], ORG, new Date("2026-11-30T12:00:00Z"))).toBe(`org:${ORG} author:bot updated:>=2026-10-31`);
    expect(() => loadScopes({ scopes: [{ name: "a", authors: ["bot"], max_age_days: 1, stale_hours: 1 }] }, workspace(), ORG, "cfg")).toThrow(PollerExit);
  });
  it("selects only PRs created from created_after on", () => {
    const load = (created_after: unknown) => loadScopes({ scopes: [{ name: "a", authors: ["x"], created_after }] }, workspace(), ORG, "cfg");
    expect(qualifier(load("2026-11-30T09:00:00+09:00")[0], ORG)).toBe(`org:${ORG} author:x created:>=2026-11-30T00:00:00Z`);
    for (const bad of ["", "2026-11-30", "2026-11-30T09:00:00", "2026-13-30T09:00:00Z", 1]) expect(() => load(bad)).toThrow(PollerExit);
  });
  it("selects only PRs untouched for stale_hours", () => {
    const s = loadScopes({ scopes: [{ name: "a", authors: ["bot"], stale_hours: 24 }] }, workspace(), ORG, "cfg");
    expect(qualifier(s[0], ORG, new Date("2026-11-30T12:00:00.500Z"))).toBe(`org:${ORG} author:bot draft:false updated:<2026-11-29T12:00:00Z`);
  });
  it("selects every waiting org PR with stale_hours alone", () => {
    const s = loadScopes({ scopes: [{ name: "a", stale_hours: 2 }] }, workspace(), ORG, "cfg");
    expect(qualifier(s[0], ORG, new Date("2026-11-30T12:00:00Z"))).toBe(`org:${ORG} draft:false updated:<2026-11-30T10:00:00Z`);
  });
  it("searches stale scopes without the incremental cursor", () => {
    const qs: string[] = [];
    const gh: Gh = (args) => {
      qs.push(args.find((a) => a.startsWith("q="))!);
      return JSON.stringify({ data: { rateLimit: { remaining: 5000 }, search: { nodes: [], pageInfo: { hasNextPage: false } } } });
    };
    fetchOpenPrs([{ name: "s", stale_hours: 2 }, { name: "r", repo: `${ORG}/repo` }], "2026-11-30T00:00:00Z", gh, ORG);
    expect(qs[0]).not.toContain("updated:>=");
    expect(qs[1]).toContain("updated:>=2026-11-30T00:00:00Z");
  });
  it("rejects a non-positive stale_hours", () => {
    expect(() => loadScopes({ scopes: [{ name: "a", authors: ["bot"], stale_hours: 0 }] }, workspace(), ORG, "cfg"))
      .toThrow("cfg: scope a stale_hours must be a positive integer");
  });
  it.each([
    [{ scopes: [] }, "cfg: scopes is empty"],
    [{ scopes: [{ name: "a" }] }, "cfg: scope a needs authors, repo, review_required, stale_hours or all"],
    [{ scopes: [{ name: "a", authors: ["x"], repo: `${ORG}/r` }] }, "cfg: scope a needs exactly one of authors or repo"],
    [{ scopes: [{ name: "a", repo: "other/r" }] }, `cfg: scope a repo must be under ${ORG}`],
    [{ scopes: [{ name: "a", authors: ["x"], repos: ["other/r"] }] }, `cfg: scope a repos needs authors and ${ORG} repos`],
  ])("rejects %j", (c, msg) => {
    expect(() => loadScopes(c, workspace(), ORG, "cfg")).toThrow(new PollerExit(msg));
  });
  it("builds author qualifiers", () => {
    expect(qualifier({ name: "a", authors: ["x", "y"] }, ORG)).toBe(`org:${ORG} author:x author:y`);
    expect(qualifier({ name: "a", authors: ["x"], repos: [`${ORG}/r`] }, ORG)).toBe(`repo:${ORG}/r author:x`);
    expect(qualifier({ name: "a", authors: ["x"], title: "t y" }, ORG)).toBe(`org:${ORG} author:x in:title "t y"`);
  });
});

describe("poll", () => {
  const base = (root: string) => ({ root, config: structuredClone(config), orgName: ORG });

  it("first run is a full sweep that enqueues in-scope PRs missing from the ledger", () => {
    const root = workspace();
    store.setRows(join(root, "pull_requests"), [{ url: url(1) }]);
    const { gh, calls } = fakeGh([{ a: [[url(1), "h1"], [url(2), "h2"]] }]);
    const out = poll({ ...base(root), gh, enqueue: () => true, now: new Date("2026-11-03T00:00:00Z") });
    expect(out).toBe(`{"full":true,"open":2,"queued":["${url(2)}"]}`);
    expect(calls[0].some((a) => a.includes("updated:"))).toBe(false);
    expect(store.doc(join(root, "poller_last_full_sweep"), "")).toBe("2026-11-03T00:00:00.000+00:00");
  });

  it("full sweep re-enqueues stale PRs known to state but absent from the ledger", () => {
    const root = workspace();
    const dir = join(root, "logs/review-poller");
    mkdirSync(dir, { recursive: true });
    store.setMap(join(root, "poller_heads"), { [url(1)]: "h1" });
    store.setDoc(join(root, "poller_last_poll"), "2026-11-03T00:10:00+00:00");
    store.setDoc(join(root, "poller_last_full_sweep"), "2026-11-02T00:00:00+00:00");
    const { gh } = fakeGh([{ a: [[url(1), "h1"]] }]);
    const out = poll({ ...base(root), gh, enqueue: () => true, now: new Date("2026-11-03T00:20:00Z") });
    expect(out).toBe(`{"full":true,"open":1,"queued":["${url(1)}"]}`);
  });

  it("enqueues changed heads incrementally, paginates, and keeps failures for retry", () => {
    const root = workspace();
    const dir = join(root, "logs/review-poller");
    mkdirSync(dir, { recursive: true });
    store.setMap(join(root, "poller_heads"), { [url(1)]: "h1", [url(9)]: "h9" });
    store.setDoc(join(root, "poller_last_poll"), "2026-11-03T00:10:00.123456+00:00");
    store.setDoc(join(root, "poller_last_full_sweep"), "2026-11-03T00:00:00+00:00");
    const { gh, calls } = fakeGh([{ a: [[url(1), "h1"], [url(2), "h2"]] }, { a: [[url(3), "h3"]] }]);
    const out = poll({ ...base(root), gh, enqueue: (u) => u !== url(3), now: new Date("2026-11-03T00:20:00Z") });
    expect(out).toBe(`{"full":false,"open":3,"queued":["${url(2)}"]}`);
    expect(calls[0]).toContain(`q=repo:${ORG}/repo -author:me is:pr is:open archived:false updated:>=2026-11-03T00:05:00Z`);
    expect(calls[1].slice(-2)).toEqual(["-f", "cursor=c1"]);
    expect(store.map(join(root, "poller_heads"))).toEqual({ [url(1)]: "h1", [url(9)]: "h9", [url(2)]: "h2" });
    expect(store.doc(join(root, "poller_last_poll"), "")).toBe("2026-11-03T00:10:00.123456+00:00");
  });

  it("owned scope judges its new PRs relevant without a judge run", () => {
    const root = workspace();
    const { gh } = fakeGh([{ a: [[url(1), "h1"]] }]);
    const owned: string[] = [];
    const cfg = { ...structuredClone(config), scopes: [{ name: "everyone", all: true, owned: true }] };
    poll({ root, config: cfg, orgName: ORG, gh, enqueue: () => true, own: (u) => (owned.push(u), true), now: new Date("2026-11-03T00:00:00Z") });
    expect(owned).toEqual([url(1)]);
  });

  it("retries unfinished owned judgments even after intake has persisted", () => {
    const root = workspace(), path = join(root, "pull_requests");
    const cfg = { scopes: [{ name: "everyone", all: true, owned: true }] };
    const run = (success: boolean) => poll({ root, orgName: ORG, config: structuredClone(cfg),
      gh: fakeGh([{ a: [[url(1), "h"]] }]).gh,
      enqueue: () => { store.setRows(path, [{ url: url(1), status: "candidate" }]); return true; }, own: () => success });
    expect(JSON.parse(run(false)).queued).toEqual([]);
    expect(store.map(join(root, "poller_heads"))).toEqual({});
    expect(store.hasDoc(join(root, "poller_last_poll"))).toBe(false);
    expect(JSON.parse(run(true)).queued).toEqual([url(1)]);
    expect(store.map(join(root, "poller_heads"))).toEqual({ [url(1)]: "h" });
  });

  it.each([true, false])("reopens a listed owned URL at the same head (full=%s) without judging it twice", full => {
    const root = workspace(), path = join(root, "pull_requests");
    const row = { url: url(1), status: "closed", relevance: { verdict: "relevant" } };
    store.setRows(path, [row]);
    store.setMap(join(root, "poller_heads"), { [url(1)]: "h" });
    for (const key of ["poller_last_poll", "poller_last_full_sweep"]) store.setDoc(join(root, key), new Date().toISOString());
    const run = (owned: boolean) => JSON.parse(poll({ root, orgName: ORG, full,
      config: { scopes: [{ name: "s", all: true, owned }] }, gh: fakeGh([{ a: [[url(1), "h"]] }]).gh,
      enqueue: () => { store.setRows(path, [{ ...row, status: "queued" }]); return true; },
      own: () => { throw Error("already judged"); } }));
    expect(run(false).queued).toEqual([]);
    expect(run(true)).toMatchObject({ full, queued: [url(1)] });
    expect(run(true).queued).toEqual([]);
  });

  it("refreshes an old poller scope at the same head without replacing the judgment or a direct request", () => {
    const root = workspace(), path = join(root, "pull_requests");
    const row = { url: url(1), status: "queued", intake: { source: "review-poller", scope: "old" },
      relevance: { verdict: "relevant", reason: "earlier judgment" } };
    store.setRows(path, [row]);
    store.setMap(join(root, "poller_heads"), { [url(1)]: "h" });
    const run = () => JSON.parse(poll({ root, orgName: ORG, full: true,
      config: { scopes: [{ name: "s", all: true, owned: true }] }, gh: fakeGh([{ a: [[url(1), "h"]] }]).gh,
      enqueue: (_, scope) => {
        expect(refreshOwnedScope(row, scope)).toBe(true);
        store.setRows(path, [row]);
        return true;
      },
      own: () => { throw Error("already judged"); } }));
    expect(run().queued).toEqual([url(1)]);
    expect(row.intake.scope).toBe("s");
    expect(row.relevance.reason).toBe("earlier judgment");
    expect(run().queued).toEqual([]);
    expect(refreshOwnedScope({ ...row, intake: { source: "user" } }, "s")).toBe(false);
  });

  it.each([true, false])("trusts an empty search only when the org is readable (full=%s)", full => {
    const root = workspace(), keys = ["poller_last_poll", "poller_last_full_sweep"].map(k => join(root, k));
    const before = "2026-11-03T00:00:00+00:00";
    for (const key of keys) store.setDoc(key, before);
    const run = (probe: Gh) => {
      const search = fakeGh([{}]).gh;
      return poll({ ...base(root), full, now: new Date("2026-11-03T00:20:00Z"), enqueue: () => true,
        gh: args => args.some(a => a.includes("organization(login")) ? probe(args) : search(args) });
    };
    expect(() => run(() => { throw Error("SAML enforcement"); })).toThrow("SAML enforcement");
    expect(() => run(() => JSON.stringify({ data: { organization: null } }))).toThrow("org not readable");
    expect(keys.map(k => store.doc(k, ""))).toEqual([before, before]);
    expect(JSON.parse(run(() => JSON.stringify({ data: { organization: { repositories: { nodes: [{ nameWithOwner: `${ORG}/repo` }] } } } })))).toEqual({ full, open: 0, queued: [] });
    expect(store.doc(keys[0], "")).toBe("2026-11-03T00:20:00.000+00:00");
  });

  it("dry-run reports changes without writing state", () => {
    const root = workspace();
    const { gh, calls } = fakeGh([{ a: [[url(1), "h1"]] }]);
    const out = poll({ ...base(root), gh, dryRun: true });
    expect(JSON.parse(out)).toEqual({ open: 1, changed: { [url(1)]: "team" } });
    expect(calls[0].some((a) => a.includes("updated:"))).toBe(false);
    expect(existsSync(join(root, "poller_heads"))).toBe(false);
  });

  it("stops when GraphQL rate limit is low", () => {
    const { gh } = fakeGh([{}], MIN_REMAINING - 1);
    expect(() => poll({ ...base(workspace()), gh })).toThrow("GraphQL rate limit low; skipping until next poll");
  });
});

import { plan, scopeExcluder, targets } from "./queue.ts";
import { intakeRecord } from "./intakectl.ts";
import { nowMicros } from "./lib/util.ts";
import { readLedger, writeLedger } from "./reviewctl/core.ts";

it.each([[true, false], [false, false], [true, true], [false, true]])("restores automatic dismissals after live OPEN (full=%s, same name=%s)", (full, sameName) => {
  const root = workspace(), path = join(root, "pull_requests");
  const scopes = [{ name: "everyone", all: true, owned: true }];
  const live = { url: url(1), state: "OPEN", isDraft: false, baseRefOid: "a".repeat(40), headRefOid: "b".repeat(40), checks: [] };
  const row = intakeRecord(url(1), 50, "PR in review scope team detected by review poller", live, nowMicros(), "review-poller", "team");
  Object.assign(row, { status: "dismissed", relevance: { verdict: "dismissed", by: "agent", at: "2026-01-01T00:00:01Z" } });
  const judge = { url: row.url, head: live.headRefOid, kind: "judge", session_id: "session" };
  store.append(join(root, "runs"), { ...judge, event: "start", at: "2026-01-01T00:00:00Z" },
    { ...judge, event: "exit", at: "2026-01-01T00:00:02Z" });
  store.setMap(join(root, "poller_heads"), { [row.url]: live.headRefOid });
  for (const key of ["poller_last_poll", "poller_last_full_sweep"]) store.setDoc(join(root, key), new Date().toISOString());
  const run = (state: string, all = true) => JSON.parse(poll({ root, orgName: ORG, full,
    config: { scopes: [{ ...scopes[0], all, ...(!all ? { repo: ORG + "/repo" } : {}) }] },
    gh: fakeGh([{ a: [[row.url, live.headRefOid]] }]).gh,
    enqueue: (_, scope) => {
      const rows = readLedger(path);
      if (refreshOwnedScope(rows[0], scope, { all, root, view: () => ({ ...live, state }) })) writeLedger(path, rows);
      return true;
    }, own: () => { throw Error("no judge needed"); } })).queued;
  const start = () => plan({}, targets(readLedger(path), scopeExcluder(scopes), new Set()), Date.now(), () => false).start;
  for (const override of [{ judge_scope: "everyone", judge_all: true }, { by: "human" }, { judge_scope: null }, { at: "2026-01-01T00:00:03Z" }]) {
    writeLedger(path, [{ ...row, relevance: { ...row.relevance, ...override } }]);
    expect(run("OPEN")).toEqual([]);
    expect(start()).toEqual([]);
  }
  store.setRows(join(root, "authored_prs"), [{ url: row.url, head_sha: live.headRefOid }]);
  store.setMap(join(root, "authored_parked"), { [row.url]: { head: live.headRefOid, note: "Hold", follow_up_at: null } });
  writeLedger(path, [row]);
  expect(run("OPEN")).toEqual([]);
  expect(start()).toEqual([]);
  store.setMap(join(root, "authored_parked"), {});
  if (full) row.intake.scope = "everyone"; // a migration has already rewritten the intake scope
  if (sameName) {
    row.intake.reason = "PR in review scope everyone detected by review poller";
    if (!full) Object.assign(row.relevance, { judge_scope: "everyone", judge_all: false });
  }
  writeLedger(path, [row]);
  expect(run("OPEN", false)).toEqual([]);
  expect(run("MERGED")).toEqual([]);
  expect(start()).toEqual([]);
  expect(run("OPEN")).toEqual([row.url]);
  expect(start()).toMatchObject([{ url: row.url, scope: "everyone", requested: true }]);
  expect(start()[0].kind).toBeUndefined();
  const [reviewed] = readLedger(path);
  writeLedger(path, [{ ...reviewed, status: "approved" }]);
  expect(run("OPEN")).toEqual([]);
  expect(start()).toEqual([]);
});
