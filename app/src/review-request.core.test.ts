import { describe, expect, test } from "bun:test";
import { putReviewRequest, reviewIntent, reviewRequests } from "../../packages/core/src/review-request.ts";

describe("reviewRequests", () => {
  test("legacy GitHub, poller and task fields map to one shape", () => {
    const row = { intake: { source: "review-poller", scope: "team" }, review_request: { active: true, reviewer: "me" }, ask: { task: "slack/1", at: "t" } };
    expect(reviewRequests(row).map((r) => [r.source, r.from, r.scope, r.strength])).toEqual([
      ["review-poller", null, "team", "optional"], ["github", "me", "direct", "required"], ["task", "slack/1", "direct", "required"],
    ]);
  });
  test("malformed generic entries are dropped", () => {
    expect(reviewRequests({ review_requests: [{ source: "jira" }, null, { strength: "required" }] })).toEqual([]);
  });
});

describe("reviewIntent", () => {
  test("no request means direct and unrequested", () => expect(reviewIntent({})).toEqual({ scope: "direct", requested: false }));
  test("a withdrawn GitHub request no longer requires a verdict", () =>
    expect(reviewIntent({ review_request: { active: false } }).requested).toBe(false));
  test("any tool can require a verdict through review_requests", () => {
    const row: Record<string, any> = {};
    expect(putReviewRequest(row, { source: "jira", from: "OPS-1", scope: "direct", strength: "required", active: true })).toBe(true);
    expect(putReviewRequest(row, { source: "jira", from: "OPS-1", scope: "direct", strength: "required", active: true })).toBe(false);
    expect(reviewIntent(row)).toEqual({ scope: "direct", requested: true });
  });
  test("an optional generic request with a scope sets the scope", () =>
    expect(reviewIntent({ review_requests: [{ source: "gitlab-poller", scope: "infra", strength: "optional" }] })).toEqual({ scope: "infra", requested: false }));
});
