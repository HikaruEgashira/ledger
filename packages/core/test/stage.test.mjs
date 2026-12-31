import assert from "node:assert/strict";
import test from "node:test";
import { issueStage, ISSUE_STAGES } from "../dist/index.js";

const stage = (l, extra = {}) => issueStage({ state: "open", labels: l.map((name) => ({ name })), ...extra });

test("the stage follows the factory labels and the close reason", () => {
  assert.equal(stage([]), "triage");
  assert.equal(stage(["factory:queued", "ready-for-doing"]), "queued");
  assert.equal(stage(["factory:queued", "factory:tracking"]), "in_progress");
  assert.equal(stage(["factory:paused"]), "human_required");
  assert.equal(stage(["factory:backlog"]), "backlog");
  assert.equal(stage(["done:pr-12"]), "verifying");
  assert.equal(stage([], { state: "closed", state_reason: "completed" }), "completed");
  assert.equal(stage([], { state: "closed", state_reason: "not_planned" }), "closed");
  assert.equal(stage([], { state: "closed", state_reason: "duplicate" }), "closed");
  assert.equal(issueStage({ state: "open", labels: ["Factory:Queued"] }), "queued");
  assert.equal(ISSUE_STAGES.length, 8);
});
