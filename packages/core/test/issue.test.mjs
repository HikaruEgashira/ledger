import test from "node:test";
import assert from "node:assert/strict";
import {applyIssue, withStoredLabels, toIssueCard} from "../dist/index.js";

test("issue snapshots reject stale events and project stored labels on open rows", () => {
  const issue = {number: 1, state: "open", labels: ["factory:queued"], updated_at: "t2"};
  const event = {issue, repository: {full_name: "org/repo"}, conclusion: "labeled"};
  const blocker = () => "host capacity";
  const row = applyIssue(null, event, "t3", blocker);
  assert.equal(row.blocker, "host capacity");
  assert.equal(applyIssue(row, {...event, issue: {...issue, updated_at: "t1"}}, "t4", blocker), null);
  const held = withStoredLabels(row, ["factory:held"], blocker);
  assert.equal(toIssueCard(held).status, "human_required");
  assert.deepEqual(row.live.labels, ["factory:queued"]);
  const done = applyIssue(row, {...event, issue: {...issue, state: "closed"}}, "t5", blocker);
  assert.equal(withStoredLabels(done, ["factory:held"], blocker), done);
  assert.equal(done.history.length, 2);
});

test("an Issue closed as a duplicate on GitHub is closed, not completed work", () => {
  const close = (state_reason, labels = []) => applyIssue(null, {conclusion: "closed", repository: {full_name: "org/repo"},
    issue: {number: 1, state: "closed", state_reason, labels, closed_at: "2026-01-02T00:00:00Z"}}, "now", () => null);
  for (const row of [close("duplicate"), close("not_planned"), close("completed", ["factory:duplicate"])])
    assert.deepEqual([row.status, row.completed_at], ["closed", null]);
  for (const reason of ["completed", null])
    assert.deepEqual([close(reason).status, close(reason).completed_at], ["completed", "2026-01-02T00:00:00Z"]);
});
