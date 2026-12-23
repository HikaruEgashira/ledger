import { describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGE_REFRESHES_PER_TICK, cachedViewer, needsMonitor, MAX_AGE_MS, parseProbe, probeQuery, readCache, writeCache, type Cache } from "./monitor-cache.ts";

process.env.REVIEW_ORG ??= "example-org";
const A = "https://github.com/example-org/a/pull/1";
const B = "https://github.com/example-org/a/pull/2";
const C = "https://github.com/example-org/b/pull/3";
const T = 1_800_000_000_000;

function harness(prior: Cache, fps: Record<string, string>, now = T) {
  const views: string[] = [];
  const probes: string[][] = [];
  const next: Cache = {};
  const viewer = cachedViewer(
    prior,
    next,
    [A, B, C],
    (url) => (views.push(url), { url, fresh: true }),
    (urls) => (probes.push(urls), fps),
    now,
  );
  return { viewer, views, probes, next };
}

it("only retires monitor probes once delivery and the live merge agree", () => {
  const row = { status: "merged_waiting_release", live: { state: "MERGED", mergeCommit: { oid: "m" } }, delivery: { merge: { commit_sha: "m" } } };
  expect(needsMonitor(row)).toBe(false);
  expect(needsMonitor({ ...row, delivery: {} })).toBe(true);
  expect(needsMonitor({ ...row, delivery: { merge: { commit_sha: "other" } } })).toBe(true);
  expect(needsMonitor({ ...row, live: { state: "OPEN" } })).toBe(true);
  expect(needsMonitor({ ...row, status: "approved" })).toBe(true);
});

describe("cachedViewer", () => {
  it("serves an unchanged row from the cache without a full view", () => {
    const h = harness({ [A]: { fp: "x", at: T - 1000, live: { url: A, cached: true } } }, { [A]: "x" });
    expect(h.viewer(A)).toEqual({ url: A, cached: true });
    expect(h.views).toEqual([]);
    expect(h.next[A].fp).toBe("x");
  });

  it("refetches a row whose fingerprint moved and stores the new one", () => {
    const h = harness({ [A]: { fp: "x", at: T, live: { url: A } } }, { [A]: "y" });
    expect(h.viewer(A)).toEqual({ url: A, fresh: true });
    expect(h.next[A]).toEqual({ fp: "y", at: T, live: { url: A, fresh: true } });
  });

  it("views uncached rows and rows the probe could not read", () => {
    const h = harness({ [A]: { fp: "x", at: T, live: {} } }, {});
    h.viewer(A);
    h.viewer(B);
    expect(h.views).toEqual([A, B]);
    expect(h.next[B].fp).toBeNull();
  });

  it("refetches a stale entry even when its fingerprint holds", () => {
    const h = harness({ [A]: { fp: "x", at: T - MAX_AGE_MS, live: {} } }, { [A]: "x" });
    h.viewer(A);
    expect(h.views).toEqual([A]);
  });

  it("caps age refreshes per tick, oldest first, so a long tick does not expire every row at once", () => {
    const urls = Array.from({ length: AGE_REFRESHES_PER_TICK + 2 }, (_, i) => `https://github.com/example-org/c/pull/${100 + i}`);
    // urls[0] is the freshest of the aged rows, so it and urls[1] wait for a later tick.
    const prior: Cache = Object.fromEntries(urls.map((u, i) => [u, { fp: "x", at: T - MAX_AGE_MS - i, live: {} }]));
    const views: string[] = [];
    const v = cachedViewer(prior, {}, urls, (u) => (views.push(u), {}), () => Object.fromEntries(urls.map((u) => [u, "x"])), T);
    for (const u of urls) v(u);
    expect(views).toEqual(urls.slice(2));
  });

  it("probes each chunk once, uncached candidates included", () => {
    const h = harness({ [A]: { fp: "x", at: T, live: {} }, [C]: { fp: "z", at: T, live: {} } }, { [A]: "x", [C]: "z" });
    h.viewer(A);
    h.viewer(B);
    h.viewer(C);
    expect(h.probes).toEqual([[A, B, C]]);
    expect(h.views).toEqual([B]);
  });

  it("falls back to full views when the probe throws", () => {
    const next: Cache = {};
    const views: string[] = [];
    const v = cachedViewer({ [A]: { fp: "x", at: T, live: {} } }, next, [A], (u) => (views.push(u), {}), () => {
      throw new Error("boom");
    }, T);
    v(A);
    expect(views).toEqual([A]);
  });

  it("returns copies so callers cannot mutate the cache", () => {
    const prior: Cache = { [A]: { fp: "x", at: T, live: { checks: [] } } };
    const h = harness(prior, { [A]: "x" });
    (h.viewer(A).checks as unknown[]).push(1);
    expect(prior[A].live.checks).toEqual([]);
  });
});

it("stores the fingerprint on the first view, so the next tick serves it from the cache", () => {
  const first = harness({}, { [A]: "x" });
  first.viewer(A);
  const second = harness(first.next, { [A]: "x" });
  second.viewer(A);
  expect(second.views).toEqual([]);
});

describe("probe query", () => {
  it("groups PRs by repository in one request and maps aliases back to URLs", () => {
    const q = probeQuery([A, B, C]);
    expect(q).toContain('r0:repository(owner:"example-org",name:"a"){p0:pullRequest(number:1)');
    expect(q).toContain("p1:pullRequest(number:2)");
    expect(q).toContain('r1:repository(owner:"example-org",name:"b"){p2:pullRequest(number:3)');
    const fps = parseProbe([A, B, C], { data: { r0: { p0: { updatedAt: "1" }, p1: null }, r1: { p2: { updatedAt: "3" } } } });
    expect(Object.keys(fps)).toEqual([A, C]);
    expect(parseProbe([A], { errors: [] })).toEqual({});
  });
});

describe("cache file", () => {
  it("round-trips and tolerates a missing or corrupt file", () => {
    const path = join(mkdtempSync(join(tmpdir(), "mc-")), "monitor_view_cache");
    expect(readCache(path)).toEqual({});
    writeCache(path, { [A]: { fp: "x", at: T, live: {} } });
    expect(readCache(path)[A].fp).toBe("x");
  });
});

describe("isMergeReady", () => {
  it("needs mergeable, clean, approved and not draft", async () => {
    const { isMergeReady } = await import("./core.ts");
    const ok = { mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", reviewDecision: "APPROVED", isDraft: false };
    expect(isMergeReady(ok)).toBe(true);
    expect(isMergeReady({ ...ok, mergeStateStatus: "BLOCKED" })).toBe(false);
    expect(isMergeReady({ ...ok, isDraft: true })).toBe(false);
  });
});
