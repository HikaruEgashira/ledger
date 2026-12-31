import assert from "node:assert/strict";
import { test } from "bun:test";
import { issueStage, ISSUE_STAGES } from "../src/index.ts";

const stage = (factory, extra = {}) => issueStage({ state: "open", factory, ...extra });

test("the stage follows the stored factory state and the close reason", () => {
  assert.equal(issueStage({ state: "open" }), "triage");
  assert.equal(stage(null), "triage");
  assert.equal(stage({ intake: "queued", ready: true }), "queued");
  assert.equal(stage({ ready: true }), "queued");
  assert.equal(stage({ intake: "queued", tracking: true }), "in_progress");
  assert.equal(stage({ intake: "backlog", tracking: true }), "backlog");
  for (const hold of ["paused", "held", "blocked", "needs_info"])
    assert.equal(stage({ intake: "queued", tracking: true, [hold]: true }), "human_required", hold);
  assert.equal(stage({ evidence: true, held: true }), "verifying");
  assert.equal(stage({ evidence: true }, { state: "closed", state_reason: "completed" }), "completed");
  assert.equal(stage({}, { state: "closed", state_reason: "not_planned" }), "closed");
  assert.equal(stage({ intake: "duplicate" }, { state: "closed", state_reason: "completed" }), "closed");
  assert.equal(ISSUE_STAGES.length, 8);
});

test("label names do not decide the stage", () => {
  const labelled = { state: "open", labels: ["factory:paused", "factory:queued", "done:pr-1", "priority:high"] };
  assert.equal(issueStage(labelled), "triage");
});


test("native duplicate closure outranks factory state; labels remain display-only", () => {
  for (const factory of [{}, {evidence:true}, {intake:"queued"}, {intake:"duplicate"}] as const)
    assert.equal(issueStage({state:"closed", state_reason:"duplicate", factory}), "closed");
  assert.equal(issueStage({state:"closed", state_reason:"completed", factory:{intake:"duplicate"}}), "closed");
  assert.equal(issueStage({state:"closed", state_reason:"completed", factory:{evidence:true}}), "completed");
  assert.equal(issueStage({state:"closed", state_reason:"not_planned"}), "closed");
  assert.equal(issueStage({state:"open", state_reason:"duplicate", factory:{evidence:true}}), "verifying");
});
