import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import * as store from "./lib/store.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { checkBlocks, fetchOpenPrs, type Gh, repoExcluder, loadScopes, MIN_REMAINING, poll, PollerExit, qualifier } from "./review-poller.ts";

const ORG = "example-org";
const url = (n: number) => `https://github.com/${ORG}/repo/pull/${n}`;

function workspace() {
  const root = mkdtempSync(join(tmpdir(), "poller-"));
  mkdirSync(join(root, "profiles"));
  writeFileSync(join(root, "profiles/p.md"), "x");
  return root;
}
const config = { exclude_authors: ["me"], scopes: [{ name: "team", repo: `${ORG}/repo`, profile: "profiles/p.md" }] };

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
      { name: "a", authors: ["x"], exclude_repo_patterns: [`${ORG}/re*`], profile: config.scopes[0].profile },
      { name: "b", repo: `${ORG}/repo`, profile: config.scopes[0].profile },
    ] }, workspace(), ORG, "cfg");
    const gh: Gh = () => fakeGh([{ a: [[url(1), "h1"]] }]).gh([]);
    expect([...fetchOpenPrs(scopes, null, gh, ORG)]).toEqual([[url(1), ["h1", "b"]]]);
  });
  it("rejects patterns outside the org", () => {
    expect(() => loadScopes({ scopes: [{ name: "a", authors: ["x"], exclude_repo_patterns: ["*"], profile: config.scopes[0].profile }] }, workspace(), ORG, "cfg")).toThrow(PollerExit);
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
  it("pending_check selects approved ready PRs whose check still blocks", () => {
    const s = loadScopes({ scopes: [{ name: "a", pending_check: "validate-review", pending_check_app_id: 1, profile: config.scopes[0].profile }] }, workspace(), ORG, "cfg");
    expect(qualifier(s[0], ORG)).toBe(`org:${ORG} review:approved draft:false`);
    expect(() => loadScopes({ scopes: [{ name: "a", pending_check: "validate-review", profile: config.scopes[0].profile }] }, workspace(), ORG, "cfg")).toThrow(PollerExit);
    const pr = (...c: (string | null)[]) => ({ commits: { nodes: [{ commit: { checkSuites: { nodes: [{ checkRuns: { nodes: c.map((conclusion) => ({ conclusion })) } }] } } }] } });
    expect(checkBlocks(pr("FAILURE"))).toBe(true);
    expect(checkBlocks(pr(null))).toBe(true);
    expect(checkBlocks(pr("FAILURE", "SUCCESS"))).toBe(false);
    expect(checkBlocks(pr())).toBe(false);
  });
  it("include_repo_patterns keeps only matching repos after search", () => {
    const s = loadScopes({ scopes: [{ name: "a", pending_check: "validate-review", pending_check_app_id: 1, include_repo_patterns: [`${ORG}/keep*`], profile: config.scopes[0].profile }] }, workspace(), ORG, "cfg");
    const node = (repo: string) => ({ url: `https://github.com/${ORG}/${repo}/pull/1`, headRefOid: "h", commits: { nodes: [{ commit: { checkSuites: { nodes: [{ checkRuns: { nodes: [{ conclusion: "FAILURE" }] } }] } } }] } });
    const gh: Gh = () => JSON.stringify({ data: { rateLimit: { remaining: 5000 }, search: { nodes: [node("keep-me"), node("drop")], pageInfo: { hasNextPage: false } } } });
    expect([...fetchOpenPrs(s, null, gh, ORG).keys()]).toEqual([`https://github.com/${ORG}/keep-me/pull/1`]);
  });
  it("selects review-required PRs across the org", () => {
    const s = loadScopes({ scopes: [{ name: "a", review_required: true, profile: config.scopes[0].profile }] }, workspace(), ORG, "cfg");
    expect(qualifier(s[0], ORG)).toBe(`org:${ORG} review:required`);
  });
  it("skips PRs untouched for max_age_days", () => {
    const s = loadScopes({ scopes: [{ name: "a", authors: ["bot"], max_age_days: 30, profile: config.scopes[0].profile }] }, workspace(), ORG, "cfg");
    expect(qualifier(s[0], ORG, new Date("2026-11-30T12:00:00Z"))).toBe(`org:${ORG} author:bot updated:>=2026-10-31`);
    expect(() => loadScopes({ scopes: [{ name: "a", authors: ["bot"], max_age_days: 1, stale_hours: 1, profile: config.scopes[0].profile }] }, workspace(), ORG, "cfg")).toThrow(PollerExit);
  });
  it("selects only PRs untouched for stale_hours", () => {
    const s = loadScopes({ scopes: [{ name: "a", authors: ["bot"], stale_hours: 24, profile: config.scopes[0].profile }] }, workspace(), ORG, "cfg");
    expect(qualifier(s[0], ORG, new Date("2026-11-30T12:00:00.500Z"))).toBe(`org:${ORG} author:bot draft:false updated:<2026-11-29T12:00:00Z`);
  });
  it("selects every waiting org PR with stale_hours alone", () => {
    const s = loadScopes({ scopes: [{ name: "a", stale_hours: 2, profile: config.scopes[0].profile }] }, workspace(), ORG, "cfg");
    expect(qualifier(s[0], ORG, new Date("2026-11-30T12:00:00Z"))).toBe(`org:${ORG} draft:false updated:<2026-11-30T10:00:00Z`);
  });
  it("searches stale scopes without the incremental cursor", () => {
    const qs: string[] = [];
    const gh: Gh = (args) => {
      qs.push(args.find((a) => a.startsWith("q="))!);
      return JSON.stringify({ data: { rateLimit: { remaining: 5000 }, search: { nodes: [], pageInfo: { hasNextPage: false } } } });
    };
    fetchOpenPrs([{ name: "s", profile: "", stale_hours: 2 }, { name: "r", profile: "", repo: `${ORG}/repo` }], "2026-11-30T00:00:00Z", gh, ORG);
    expect(qs[0]).not.toContain("updated:>=");
    expect(qs[1]).toContain("updated:>=2026-11-30T00:00:00Z");
  });
  it("rejects a non-positive stale_hours", () => {
    expect(() => loadScopes({ scopes: [{ name: "a", authors: ["bot"], stale_hours: 0, profile: config.scopes[0].profile }] }, workspace(), ORG, "cfg"))
      .toThrow("cfg: scope a stale_hours must be a positive integer");
  });
  it.each([
    [{ scopes: [] }, "cfg: scopes is empty"],
    [{ scopes: [{ name: "a", repo: `${ORG}/r`, profile: "missing.md" }] }, "cfg: scope a profile not found"],
    [{ scopes: [{ name: "a", profile: "profiles/p.md" }] }, "cfg: scope a needs authors, repo, review_required, stale_hours or pending_check"],
    [{ scopes: [{ name: "a", authors: ["x"], repo: `${ORG}/r`, profile: "profiles/p.md" }] }, "cfg: scope a needs exactly one of authors or repo"],
    [{ scopes: [{ name: "a", repo: "other/r", profile: "profiles/p.md" }] }, `cfg: scope a repo must be under ${ORG}`],
    [{ scopes: [{ name: "a", authors: ["x"], repos: ["other/r"], profile: "profiles/p.md" }] }, `cfg: scope a repos needs authors and ${ORG} repos`],
  ])("rejects %j", (c, msg) => {
    expect(() => loadScopes(c, workspace(), ORG, "cfg")).toThrow(new PollerExit(msg));
  });
  it("builds author qualifiers", () => {
    expect(qualifier({ name: "a", profile: "", authors: ["x", "y"] }, ORG)).toBe(`org:${ORG} author:x author:y`);
    expect(qualifier({ name: "a", profile: "", authors: ["x"], repos: [`${ORG}/r`] }, ORG)).toBe(`repo:${ORG}/r author:x`);
    expect(qualifier({ name: "a", profile: "", authors: ["x"], title: "t y" }, ORG)).toBe(`org:${ORG} author:x in:title "t y"`);
  });
});

describe("poll", () => {
  const base = (root: string) => ({ root, config: structuredClone(config), orgName: ORG });

  it("first run is a full sweep that enqueues in-scope PRs missing from the ledger", () => {
    const root = workspace();
    writeFileSync(join(root, "pull_requests.jsonl"), JSON.stringify({ url: url(1) }) + "\n");
    const { gh, calls } = fakeGh([{ a: [[url(1), "h1"], [url(2), "h2"]] }]);
    const out = poll({ ...base(root), gh, enqueue: () => true, now: new Date("2026-11-03T00:00:00Z") });
    expect(out).toBe(`{"full":true,"open":2,"queued":["${url(2)}"]}`);
    expect(calls[0].some((a) => a.includes("updated:"))).toBe(false);
    expect(store.readText(join(root, "logs/review-poller/last_full_sweep.txt"))).toBe("2026-11-03T00:00:00.000+00:00");
  });

  it("full sweep re-enqueues stale PRs known to state but absent from the ledger", () => {
    const root = workspace();
    const dir = join(root, "logs/review-poller");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "heads.json"), JSON.stringify({ [url(1)]: "h1" }));
    writeFileSync(join(dir, "last_poll.txt"), "2026-11-03T00:10:00+00:00");
    writeFileSync(join(dir, "last_full_sweep.txt"), "2026-11-02T00:00:00+00:00");
    const { gh } = fakeGh([{ a: [[url(1), "h1"]] }]);
    const out = poll({ ...base(root), gh, enqueue: () => true, now: new Date("2026-11-03T00:20:00Z") });
    expect(out).toBe(`{"full":true,"open":1,"queued":["${url(1)}"]}`);
  });

  it("enqueues changed heads incrementally, paginates, and keeps failures for retry", () => {
    const root = workspace();
    const dir = join(root, "logs/review-poller");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "heads.json"), JSON.stringify({ [url(1)]: "h1", [url(9)]: "h9" }));
    writeFileSync(join(dir, "last_poll.txt"), "2026-11-03T00:10:00.123456+00:00");
    writeFileSync(join(dir, "last_full_sweep.txt"), "2026-11-03T00:00:00+00:00");
    const { gh, calls } = fakeGh([{ a: [[url(1), "h1"], [url(2), "h2"]] }, { a: [[url(3), "h3"]] }]);
    const out = poll({ ...base(root), gh, enqueue: (u) => u !== url(3), now: new Date("2026-11-03T00:20:00Z") });
    expect(out).toBe(`{"full":false,"open":3,"queued":["${url(2)}"]}`);
    expect(calls[0]).toContain(`q=repo:${ORG}/repo -author:me is:pr is:open archived:false updated:>=2026-11-03T00:05:00Z`);
    expect(calls[1].slice(-2)).toEqual(["-f", "cursor=c1"]);
    expect(JSON.parse(store.readText(join(dir, "heads.json"))!)).toEqual({ [url(1)]: "h1", [url(9)]: "h9", [url(2)]: "h2" });
    expect(store.readText(join(dir, "last_poll.txt"))).toBe("2026-11-03T00:10:00.123456+00:00");
  });

  it("dry-run reports changes without writing state", () => {
    const root = workspace();
    const { gh, calls } = fakeGh([{ a: [[url(1), "h1"]] }]);
    const out = poll({ ...base(root), gh, dryRun: true });
    expect(JSON.parse(out)).toEqual({ open: 1, changed: { [url(1)]: "team" } });
    expect(calls[0].some((a) => a.includes("updated:"))).toBe(false);
    expect(existsSync(join(root, "logs/review-poller/heads.json"))).toBe(false);
  });

  it("stops when GraphQL rate limit is low", () => {
    const { gh } = fakeGh([{}], MIN_REMAINING - 1);
    expect(() => poll({ ...base(workspace()), gh })).toThrow("GraphQL rate limit low; skipping until next poll");
  });
});
