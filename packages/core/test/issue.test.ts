import { test } from "bun:test";
import assert from "node:assert/strict";
import {applyIssue, withStoredLabels, toIssueCard} from "../src/index.ts";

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
