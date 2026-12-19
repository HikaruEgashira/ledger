import { expect, test } from "bun:test";
import * as store from "./lib/store.ts";
import { askReviews, ownerTeam, prUrls, reopenOnRequest, reviewVerdict } from "./task-reviews.ts";
import { loadSources } from "./lib/sources.ts";
import { dropOwnedReviews, foldTaskCards, linkReviews, owedReviews, settleReviews, syncPrompt, validate, type TaskRow } from "./tasks.ts";

const PR = "https://github.com/acme/x/pull/105";
const row = (o: Partial<TaskRow> = {}): TaskRow => ({ id: "slack:C1:1.2", source: "slack", axis: "review", url: "u", title: "t", counterpart: "c", activity: "1.2", ball: "triage", intake_at: "", synced_at: "", ...o }) as TaskRow;

test("prUrls keeps canonical PR URLs only", () => {
  expect(prUrls([`${PR}/commits`, PR, "https://github.com/acme/x/issues/1", 3])).toEqual([PR]);
  expect(prUrls(undefined)).toEqual([]);
});

test("a request naming a PR waits on the review ledger, linked to it", () => {
  const r = row();
  expect(linkReviews(r, [PR], "2026-12-03T00:00:00Z")).toBe(true);
  expect(r).toMatchObject({ ball: "theirs", reviews: [PR], links: [PR] });
  expect(linkReviews(r, [], "2026-12-03T00:00:00Z")).toBe(false);
});

test("the task comes back once the ledger settles every PR", () => {
  const r = row({ ball: "theirs", reviews: [PR], review_asked_by: "please review" });
  expect(settleReviews([r], [{ url: PR, status: "queued" }], "n")).toEqual([]);
  expect(reviewVerdict([PR], [])).toBeNull();
  expect(settleReviews([r], [{ url: PR, status: "approved" }], "n")).toEqual([r.id]);
  expect(r.ball).toBe("mine");
  expect(r.note).toContain("approved");
});

test("mention phase searches only the recent window", () => {
  const { mkdtempSync } = require("node:fs");
  const ledger = `${mkdtempSync(`${process.env.TMPDIR ?? "/tmp"}/tasks-`)}/tasks`;
  const p = syncPrompt(ledger, loadSources().filter((s) => s.name === "slack"), Date.now(), "mention")!;
  const run = JSON.parse(p.slice(p.indexOf("[")));
  expect(Object.keys(run[0]).sort()).toEqual(["connector", "mcp", "recent_from", "source"]);
});

test("validate drops non-PR prs", () => {
  const v = validate({ source: "slack", axis: "review", url: "https://example.slack.com/archives/C00000000/p1700000000000000", activity: "1", ball: "triage", prs: ["nope"] });
  expect(v.prs).toBeUndefined();
});

test("only a worker's hand-off owes an intake, never a PR the thread merely names", () => {
  expect(owedReviews(row({ prs: [PR], ball: "mine" }))).toEqual([]);
  expect(owedReviews(row({ review_asks: [PR] }))).toEqual([PR]);
  expect(owedReviews(row({ review_asks: [PR], for: "x" }))).toEqual([]);
  expect(owedReviews(row({ review_asks: [PR], via: "keyword" }))).toEqual([]);
});

test("new thread activity on a reviewed PR is not a re-request until a worker hands it over again", () => {
  const r = row({ ball: "done", reviews: [PR], prs: [PR], activity: "1.3", reviews_activity: "1.2" });
  expect(owedReviews(r)).toEqual([]);
  r.review_asks = [PR];
  expect(linkReviews(r, [PR], "2026-12-03T00:00:00Z")).toBe(true);
  expect(r).toMatchObject({ ball: "theirs", reviews_activity: "1.3", note: "再レビュー依頼をレビュー台帳へ連携" });
  expect(r.review_asks).toBeUndefined();
  expect(owedReviews(r)).toEqual([]);
});

test("a re-request reopens a changes_requested row in the review ledger", () => {
  const { mkdtempSync, writeFileSync } = require("node:fs");
  const ledger = `${mkdtempSync(`${process.env.TMPDIR ?? "/tmp"}/rr-`)}/pull_requests`;
  const PR = "https://github.com/example-org/x/pull/105";
  store.setRows(ledger, []);
  const view = () => ({ url: PR, state: "OPEN", isDraft: false, checks: [], baseRefOid: "a".repeat(40), headRefOid: "b".repeat(40), updatedAt: "2026-12-03T00:00:00Z" });
  expect(askReviews([PR], "t1", ledger, view as any).added).toEqual([PR]);
  const { readLedger, writeLedger } = require("./reviewctl/core.ts");
  const rows = readLedger(ledger);
  rows[0].status = "changes_requested";
  writeLedger(ledger, rows);
  askReviews([PR], "t1", ledger, view as any);
  expect(readLedger(ledger)[0].status).toBe("queued");
});

test("a task tied to a PR card folds into it instead of showing twice", () => {
  const pr = { url: PR, action: "review" as string | null };
  const other = row({ id: "slack:C1:9.9", url: "u2" });
  const out = foldTaskCards([pr], [{ id: "slack:C1:1.2" }, { id: other.id }], [row({ reviews: [PR], counterpart: "Usui" }), other]);
  expect(out.map((t) => t.id)).toEqual([other.id]);
  expect(pr.action).toBe("review · slack: Usui");
});

test("a re-request after my verdict reopens the row; merged and closed stay", () => {
  expect(reopenOnRequest("changes_requested")).toBe("queued");
  expect(reopenOnRequest("human_required")).toBe("queued");
  expect(reopenOnRequest("merged")).toBe("merged");
  expect(reopenOnRequest("closed")).toBe("closed");
  expect(reopenOnRequest("queued")).toBe("queued");
});

test("a settled review with no quoted ask to me closes silently", () => {
  const r = row({ ball: "theirs", reviews: [PR] });
  expect(settleReviews([r], [{ url: PR, status: "merged" }], "n")).toEqual([]);
  expect(r.ball).toBe("done");
});

test("a PR already requested from an owner team is not mine", () => {
  expect(ownerTeam({ reviewRequests: [{ slug: "Acme-Team" }] }, new Set(["acme-team"]))).toBe("acme-team");
  expect(ownerTeam({ reviewRequests: [{ login: "someone" }] }, new Set(["acme-team"]))).toBeNull();
  const r = row({ review_asks: [PR] });
  expect(dropOwnedReviews(r, [PR], "n")).toBe(true);
  expect(r).toMatchObject({ ball: "done" });
  expect(r.review_asks).toBeUndefined();
});
