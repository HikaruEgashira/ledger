import test from "node:test";
import assert from "node:assert/strict";
import { admitted, peers, putReviewRequest, reviewIntent } from "../dist/index.js";

test("legacy GitHub and task fields and generic review_requests read as one intent", () => {
  assert.deepEqual(reviewIntent({ review_request: { active: true, reviewer: "me" } }), { scope: "direct", requested: true });
  assert.deepEqual(reviewIntent({ intake: { source: "review-poller", scope: "team" } }), { scope: "team", requested: false });
  const row = {};
  assert.equal(putReviewRequest(row, { source: "jira", from: "OPS-1", scope: "direct", strength: "required", active: true }), true);
  assert.deepEqual(reviewIntent(row), { scope: "direct", requested: true });
});

test("a peer review drops only unrequested PRs", () => {
  const p = peers({ author: { login: "dev" }, latestReviews: [{ author: { login: "peer" }, state: "COMMENTED" }] }, new Set());
  assert.equal(admitted([], p), false);
  assert.equal(admitted([{ source: "x", from: null, scope: "direct", strength: "required", active: true }], p), true);
});
