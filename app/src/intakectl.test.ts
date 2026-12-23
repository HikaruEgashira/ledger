import { expect, test } from "bun:test";
import { canonicalUrls, intakeRecord, requestAgain, main, validateReason } from "./intakectl.ts";
import { nowMicros, timestamp } from "./lib/util.ts";
import { targets } from "./queue.ts";
import { newRow } from "./reviewctl/core.ts";

const URL = "https://github.com/example-org/example/pull/1";
const live = { url: URL, state: "OPEN", isDraft: false, baseRefOid: "a".repeat(40), headRefOid: "b".repeat(40), checks: [] };
const user = (changes = {}) => intakeRecord(URL, 50, "requested by URL", { ...live, ...changes }, nowMicros(), "user");

test("a user URL records a required direct request and goes through judgment", () => {
  expect(newRow(URL, 50).status).toBe("candidate");
  const row = user();
  expect(row.intake).toMatchObject({ mode: "trusted-exact-url", source: "user", reason: "requested by URL" });
  expect(row.intake.scope).toBeUndefined();
  expect(row.approval).toBeNull();
  expect(targets([row], () => true, new Set())[0]).toMatchObject({ url: URL, kind: "judge", scope: "direct", requested: true });
  const polled = intakeRecord(URL, 50, "poll", live, nowMicros(), "review-poller", "team");
  expect(polled.review_requests).toBeUndefined();
  expect(polled.intake.scope).toBe("team");
});

test("exact user intake rejects drafts, closed or mismatched PRs", () => {
  for (const change of [{ isDraft: true }, { isDraft: undefined }, { state: "CLOSED" }, { state: "MERGED" }, { url: URL + "2" }])
    expect(() => user(change)).toThrow();
});

test("only exact in-org URLs are eligible and duplicate inputs collapse", () => {
  expect(canonicalUrls([URL, URL + "/"])).toEqual([URL]);
  for (const value of [URL.replace("example-org", "other"), URL + "?q=foo", URL.replace("example/", "*/"), "https://github.com/search"])
    expect(() => canonicalUrls([value])).toThrow();
  expect(() => validateReason("  ")).toThrow();
});

test("intake requires an explicit source and only pollers supply scope", () => {
  for (const args of [[], ["--source", "slack", "--scope", "x"], ["--source", "review-poller"], ["--source", "user", "--scope", "x"]])
    expect(main(["add", URL, "--reason", "manual", ...args])).not.toBe(0);
});

test("a newer exact request reopens only the dismissal and keeps the poller evidence", () => {
  const now = nowMicros();
  const row = intakeRecord(URL, 8, "poll", live, now - 10, "review-poller", "team");
  const intake = row.intake;
  const relevance = { verdict: "dismissed", at: timestamp(now - 2) };
  Object.assign(row, { status: "dismissed", relevance, evidence_sha256: "kept", review_requests: [{ source: "task", from: "t" }] });
  const changed = { ...live, headRefOid: "c".repeat(40) };
  expect(requestAgain(row, "please review", now, now - 2, () => live)).toBe(false);
  for (const bad of [{ state: "CLOSED" }, { isDraft: true }, { url: URL.replace("example-org", "other") }])
    expect(() => requestAgain(row, "please review", now, now - 1, () => ({ ...live, ...bad }))).toThrow();
  expect(row.status).toBe("dismissed");
  expect(requestAgain(row, "please review", now, now - 1, () => changed)).toBe(true);
  expect(row).toMatchObject({ status: "candidate", priority: 8, intake, relevance, evidence_sha256: "kept" });
  expect(row.review_requests).toEqual([{ source: "task", from: "t" },
    { source: "user", from: null, scope: "direct", strength: "required", active: true, reason: "please review", at: timestamp(now - 1) }]);
  expect(targets([row], () => true, new Set())[0]).toMatchObject({ kind: "judge", requested: true, head: changed.headRefOid });
  expect(requestAgain(row, "please review", now, null, () => live)).toBe(false);
  row.status = "dismissed";
  expect(requestAgain(row, "please review", now, now - 1, () => live)).toBe(false);
  expect(requestAgain(row, "please review", now, now, () => live)).toBe(true);
  expect(row.review_requests).toHaveLength(2);
});
