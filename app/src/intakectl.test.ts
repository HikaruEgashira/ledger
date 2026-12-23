import { expect, test } from "bun:test";
import { canonicalUrls, intakeRecord, main, validateReason } from "./intakectl.ts";
import { nowMicros } from "./lib/util.ts";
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
