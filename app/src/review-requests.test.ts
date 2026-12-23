import { describe, expect, it, test } from "bun:test";
import { beforeVerdict, behindRequest, dedupeByUrl, dismissedReview, judgeDirect, statusOnRequest, verdictSince } from "./review-requests.ts";

describe("verdictSince", () => {
  const seen = "2026-12-18T07:41:11Z";
  it("keeps a still-listed request as the same event when my last verdict predates the sighting", () => {
    expect(verdictSince({ change_request: { submitted_at: "2026-12-18T00:31:35Z" } }, seen)).toBe(false);
    expect(verdictSince({}, seen)).toBe(false);
  });
  it("treats a request listed after a newer verdict of mine as a re-request", () => {
    expect(verdictSince({ change_request: { submitted_at: "2026-12-18T07:50:00Z" } }, seen)).toBe(true);
    expect(verdictSince({ approval: { approved_at: "2026-12-18T07:50:00Z" } }, seen)).toBe(true);
  });
  it("refreshes when the previous sighting time is unknown", () => {
    expect(verdictSince({}, undefined)).toBe(true);
  });
});

describe("beforeVerdict", () => {
  const row = { change_request: { submitted_at: "2026-12-18T07:50:00Z" } };
  it("drops a listing the search read before my verdict", () => {
    expect(beforeVerdict(row, { pr_updated_at: "2026-12-18T07:41:11Z" })).toBe(true);
    expect(beforeVerdict({ approval: { approved_at: "2026-12-18T07:50:00Z" } }, { pr_updated_at: "2026-12-18T07:41:11Z" })).toBe(true);
  });
  it("keeps a re-request, which moves the PR past my verdict", () => {
    expect(beforeVerdict(row, { pr_updated_at: "2026-12-18T07:50:01Z" })).toBe(false);
    expect(beforeVerdict({}, { pr_updated_at: "2026-12-18T07:41:11Z" })).toBe(false);
  });
});

describe("behindRequest", () => {
  const row = (head?: string) => ({ live: head ? { headRefOid: head } : {} });
  it("refreshes a known row only when the request is on another head", () => {
    expect(behindRequest(row("a"), { head_sha: "b" })).toBe(true);
    expect(behindRequest(row("a"), { head_sha: "a" })).toBe(false);
    expect(behindRequest(row(), { head_sha: "b" })).toBe(false);
    expect(behindRequest(undefined, { head_sha: "b" })).toBe(false);
  });
});

describe("statusOnRequest", () => {
  const row = (status: string, at?: string) => ({ status, relevance: { verdict: "dismissed", at } });
  const judged = "2026-12-22T06:20:54.576632Z";
  it("sends a PR dismissed before I was requested back to the judge", () => {
    expect(statusOnRequest(row("dismissed", judged), "2026-12-22T07:26:45.458140Z")).toBe("candidate");
  });
  it("keeps a dismissal that already saw the request", () => {
    expect(statusOnRequest(row("dismissed", judged), "2026-12-22T06:18:54.973347Z")).toBe("dismissed");
  });
  it("reopens my verdicts and leaves finished rows alone", () => {
    expect(statusOnRequest(row("changes_requested", judged), judged)).toBe("queued");
    expect(statusOnRequest(row("approved", judged), judged)).toBe("queued");
    for (const s of ["closed", "completed", "candidate"]) expect(statusOnRequest(row(s, judged), "2026-12-22T07:26:45Z")).toBe(s);
  });
});

describe("judgeDirect", () => {
  const at = "2026-12-22T20:10:02Z";
  it("records an unjudged or dismissed row as mine without a judge run", () => {
    for (const row of [{ status: "candidate" }, { status: "queued" }, { status: "dismissed", relevance: { verdict: "dismissed", at: "2026-12-22T21:08:00Z" } }] as Record<string, any>[]) {
      expect(judgeDirect(row, "me", at)).toBe(true);
      expect(row).toEqual({ status: "queued", relevance: { verdict: "relevant", reason: "GitHub requests me by login", by: "rule", at } });
    }
  });
  it("leaves judged and finished rows as they are", () => {
    for (const row of [{ status: "queued", relevance: { verdict: "relevant", by: "agent" } }, { status: "closed" }, { status: "completed" }, { status: "approved" }] as Record<string, any>[]) {
      const before = structuredClone(row);
      expect(judgeDirect(row, "me", at)).toBe(false);
      expect(row).toEqual(before);
    }
  });
});

const sha = "a".repeat(40);
const pr = (reviews: object[], hasNextPage = false) => ({
  url: "https://github.com/example-org/repo/pull/1",
  number: 1,
  state: "OPEN",
  baseRefOid: sha,
  headRefOid: sha,
  updatedAt: "2026-10-23T00:00:00Z",
  repository: { nameWithOwner: "example-org/repo" },
  latestReviews: { nodes: reviews, pageInfo: { hasNextPage } },
});

describe("dismissedReview", () => {
  it("matches when the login's latest review is dismissed", () => {
    const got = dismissedReview(pr([{ author: { login: "Me" }, state: "DISMISSED" }]), "me");
    expect(got?.url).toBe("https://github.com/example-org/repo/pull/1");
  });

  it("ignores other states and other reviewers", () => {
    expect(dismissedReview(pr([{ author: { login: "me" }, state: "APPROVED" }]), "me")).toBeNull();
    expect(dismissedReview(pr([{ author: { login: "x" }, state: "DISMISSED" }]), "me")).toBeNull();
  });

  it("rejects incomplete latestReviews", () => {
    expect(() => dismissedReview(pr([], true), "me")).toThrow(/latestReviews is incomplete/);
  });
});

test("a PR seen in two search slices keeps its latest observation instead of failing the sync", () => {
  const u = "https://github.com/o/r/pull/1";
  const out = dedupeByUrl([{ url: u, pr_updated_at: "2026-01-01T00:00:00Z" }, { url: "https://github.com/o/r/pull/0" }, { url: u, pr_updated_at: "2026-01-02T00:00:00Z" }]);
  expect(out.map((r) => r.url)).toEqual(["https://github.com/o/r/pull/0", u]);
  expect(out[1].pr_updated_at).toBe("2026-01-02T00:00:00Z");
});

import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { directRequestsEnabled, syncDirectRequests } from "./review-requests.ts";
import { applyLive, newRow, readLedger, writeLedger } from "./reviewctl/core.ts";
import { targets } from "./queue.ts";

const url = "https://github.com/example-org/example/pull/1";
const request = { url, head_sha: "a".repeat(40), base_sha: "b".repeat(40), reviewer: "me", pr_updated_at: "2026-01-03T00:00:00Z" };
const open = { url, headRefOid: request.head_sha, baseRefOid: request.base_sha, isDraft: false, checks: [],
  state: "OPEN", updatedAt: request.pr_updated_at, reviewRequests: [{ login: "me" }] };
const path = () => join(mkdtempSync(join(tmpdir(), "review-generation-")), "pull_requests");

test.each(["OPEN", "CLOSED", "MERGED", "withdrawn"])("close → sync → request on %s → sync twice", (state) => {
  const ledger = path(), row = newRow(url, 50);
  applyLive(row, { ...open, state: "CLOSED", updatedAt: "2026-01-02T00:00:00Z" });
  writeLedger(ledger, [row]);
  syncDirectRequests([], [], "me", ledger);
  const view = () => state === "withdrawn" ? { ...open, reviewRequests: [] } : { ...open, state };
  const run = () => syncDirectRequests([request], [], "me", ledger, view)[0];
  run();
  const after = readLedger(ledger)[0]!;
  expect(run()).toEqual([]);
  expect(readLedger(ledger)[0]).toEqual(after);
  expect(after.request_generation ?? 0).toBe(state === "OPEN" ? 1 : 0);
  expect(targets([after], () => false, new Set(["me"]))).toHaveLength(state === "OPEN" ? 1 : 0);
});

test.each(["queued", "approved", "changes_requested"])("listing with new updatedAt after a verdict advances %s only once", (status) => {
  const ledger = path(), row = newRow(url, 50);
  Object.assign(row, { status, live: open, approval: { approved_at: "2026-01-02T00:00:00Z" },
    review_request: { ...request, active: true, observed_at: "2026-01-01T00:00:00Z", pr_updated_at: "2026-01-01T00:00:00Z" } });
  writeLedger(ledger, [row]);
  const run = () => syncDirectRequests([request], [], "me", ledger)[0];
  expect(run().map((e) => e.event)).toContain("REQUEST_READDED");
  expect(run()).toEqual([]);
  expect(readLedger(ledger)[0]).toMatchObject({ status: "queued", request_generation: 1 });
});

test("doctor and direct intake share the explicit opt-out", () => {
  expect(directRequestsEnabled({ direct_requests: false })).toBe(false);
  expect(directRequestsEnabled({})).toBe(true);
});
