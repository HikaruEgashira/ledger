import { test } from "bun:test";
import assert from "node:assert/strict";
import { admitted, isBot, isHumanActor, peers, putReviewRequest, reviewIntent } from "../src/index.ts";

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

test("GitHub actor classification uses the type, shared bot logins, and positive human identity", () => {
  for (const actor of [undefined, null, {}, { type: "User", login: "" }]) {
    assert.equal(isBot(actor), false);
    assert.equal(isHumanActor(actor), false);
  }
  for (const actor of [{ type: "Bot" }, { type: "Bot", login: "robot" }, { login: "app/example" },
    { type: "User", login: "Claude" }, { login: "test[BOT]" }]) {
    assert.equal(isBot(actor), true);
    assert.equal(isHumanActor(actor), false);
  }
  assert.equal(isHumanActor({ login: "octocat" }), true);
  assert.equal(isBot({ type: "User", login: "octocat" }), false);
});
