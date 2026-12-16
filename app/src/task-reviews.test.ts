import { expect, test } from "bun:test";
import { askReviews, prUrls, reopenOnRequest, reviewVerdict } from "./task-reviews.ts";
import { loadSources } from "./lib/sources.ts";
import { foldTaskCards, linkReviews, owedReviews, settleReviews, syncPrompt, validate, type TaskRow } from "./tasks.ts";

const PR = "https://github.com/C-FO/x/pull/105";
const row = (o: Partial<TaskRow> = {}): TaskRow => ({ id: "slack:C1:1.2", source: "slack", axis: "review", url: "u", title: "t", counterpart: "c", activity: "1.2", ball: "triage", intake_at: "", synced_at: "", ...o }) as TaskRow;

test("prUrls keeps canonical PR URLs only", () => {
  expect(prUrls([`${PR}/commits`, PR, "https://github.com/C-FO/x/issues/1", 3])).toEqual([PR]);
  expect(prUrls(undefined)).toEqual([]);
});

test("a request naming a PR waits on the review ledger, linked to it", () => {
  const r = row();
  expect(linkReviews(r, [PR], "2026-12-03T00:00:00Z")).toBe(true);
  expect(r).toMatchObject({ ball: "theirs", reviews: [PR], links: [PR] });
  expect(linkReviews(r, [PR], "2026-12-03T00:00:00Z")).toBe(false);
});

test("the task comes back once the ledger settles every PR", () => {
  const r = row({ ball: "theirs", reviews: [PR] });
  expect(settleReviews([r], [{ url: PR, status: "queued" }], "n")).toEqual([]);
  expect(reviewVerdict([PR], [])).toBeNull();
  expect(settleReviews([r], [{ url: PR, status: "approved" }], "n")).toEqual([r.id]);
  expect(r.ball).toBe("mine");
  expect(r.note).toContain("approved");
});

test("mention phase searches only the recent window", () => {
  const { mkdtempSync } = require("node:fs");
  const ledger = `${mkdtempSync(`${process.env.TMPDIR ?? "/tmp"}/tasks-`)}/tasks.jsonl`;
  const p = syncPrompt(ledger, loadSources().filter((s) => s.name === "slack"), Date.now(), "mention")!;
  const run = JSON.parse(p.slice(p.indexOf("[")));
  expect(Object.keys(run[0]).sort()).toEqual(["connector", "mcp", "recent_from", "source"]);
});

test("validate drops non-PR prs", () => {
  const v = validate({ source: "slack", axis: "review", url: "https://freee.slack.com/archives/C08HUHL0K1N/p1796122906605269", activity: "1", ball: "triage", prs: ["nope"] });
  expect(v.prs).toBeUndefined();
});

test("only my open review requests owe an intake, until linked", async () => {
  const { owedReviews } = await import("./tasks.ts");
  expect(owedReviews(row({ prs: [PR] }))).toEqual([PR]);
  expect(owedReviews(row({ prs: [PR], reviews: [PR] }))).toEqual([]);
  expect(owedReviews(row({ prs: [PR], for: "x" }))).toEqual([]);
  expect(owedReviews(row({ prs: [PR], via: "keyword" }))).toEqual([]);
});

test("a re-request naming an already-reviewed PR goes back to the ledger instead of reporting the old verdict", () => {
  const r = row({ ball: "done", reviews: [PR], prs: [PR], activity: "1.2", reviews_activity: "1.2" });
  expect(owedReviews(r)).toEqual([]);
  r.activity = "1.3";
  r.ball = "triage";
  expect(owedReviews(r)).toEqual([PR]);
  expect(linkReviews(r, [PR], "2026-12-03T00:00:00Z")).toBe(true);
  expect(r).toMatchObject({ ball: "theirs", reviews_activity: "1.3", note: "再レビュー依頼をレビュー台帳へ連携" });
  expect(owedReviews(r)).toEqual([]);
});

test("a re-request reopens a changes_requested row in the review ledger", () => {
  const { mkdtempSync, writeFileSync } = require("node:fs");
  const ledger = `${mkdtempSync(`${process.env.TMPDIR ?? "/tmp"}/rr-`)}/pull_requests.jsonl`;
  const PR = "https://github.com/example-org/x/pull/105";
  writeFileSync(ledger, "");
  const view = () => ({ url: PR, state: "OPEN", isDraft: false, checks: [], baseRefOid: "a".repeat(40), headRefOid: "b".repeat(40), updatedAt: "2026-12-03T00:00:00Z" });
  expect(askReviews([PR], "t1", ledger, view as any).added).toEqual([PR]);
  const { readLedger, writeLedger } = require("./reviewctl/core.ts");
  const rows = readLedger(ledger);
  rows[0].status = "changes_requested";
  writeLedger(ledger, rows);
  askReviews([PR], "t1", ledger, view as any);
  expect(readLedger(ledger)[0].status).toBe("queued");
  expect(readLedger(ledger)[0].priority).toBe(10);
  const poller = readLedger(ledger);
  poller[0].priority = 50;
  writeLedger(ledger, poller);
  askReviews([PR], "t1", ledger, view as any);
  expect(readLedger(ledger)[0].priority).toBe(10);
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
