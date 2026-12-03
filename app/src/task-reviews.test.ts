import { expect, test } from "bun:test";
import { prUrls, reviewVerdict } from "./task-reviews.ts";
import { loadSources } from "./lib/sources.ts";
import { linkReviews, settleReviews, syncPrompt, validate, type TaskRow } from "./tasks.ts";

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
