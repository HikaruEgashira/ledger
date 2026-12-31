import { test } from "bun:test";
import assert from "node:assert/strict";
import {applyIssue, withStoredState, toIssueCard} from "../src/index.ts";

test("issue snapshots reject stale events and project the stored state on open rows", () => {
  const issue = {number: 1, state: "open", labels: ["bug"], factory: {intake: "queued"}, updated_at: "t2"};
  const event = {issue, repository: {full_name: "org/repo"}, conclusion: "labeled"};
  const seen = [];
  const blocker = (waiting) => { seen.push(waiting); return "host capacity"; };
  const row = applyIssue(null, event, "t3", blocker);
  assert.equal(row.status, "queued");
  assert.equal(row.blocker, "host capacity");
  assert.deepEqual(seen, [{state: "open", labels: [{name: "bug"}], factory: {intake: "queued"}}]);
  assert.equal(applyIssue(row, {...event, issue: {...issue, updated_at: "t1"}}, "t4", blocker), null);
  const held = withStoredState(row, {held: true}, blocker);
  assert.equal(toIssueCard(held).status, "human_required");
  assert.deepEqual(held.live.factory, {intake: "queued", held: true});
  assert.deepEqual(row.live.factory, {intake: "queued"});
  assert.deepEqual(toIssueCard(held).labels, ["bug"]);
  assert.equal(withStoredState(row, null, blocker), row);
  const done = applyIssue(row, {...event, issue: {...issue, state: "closed"}}, "t5", blocker);
  assert.equal(withStoredState(done, {held: true}, blocker), done);
  assert.equal(done.history.length, 2);
});

test("an event without the factory state keeps the stored one, and labels change nothing", () => {
  const event = (labels, updated_at) => ({issue: {number: 1, state: "open", labels, updated_at},
    repository: {full_name: "org/repo"}, conclusion: "labeled"});
  const row = withStoredState(applyIssue(null, event([], "t1"), "t1", () => null), {tracking: true}, () => null);
  assert.equal(row.status, "in_progress");
  const next = applyIssue(row, event(["factory:paused", "done:pr-1"], "t2"), "t2", () => null);
  assert.equal(next.status, "in_progress");
  assert.deepEqual(next.live.labels, ["factory:paused", "done:pr-1"]);
});

test("an Issue closed as a duplicate on GitHub is closed, not completed work", () => {
  const close = (state_reason, factory = {}) => applyIssue(null, {conclusion: "closed", repository: {full_name: "org/repo"},
    issue: {number: 1, state: "closed", state_reason, factory, closed_at: "2026-01-02T00:00:00Z"}}, "now", () => null);
  for (const row of [close("duplicate"), close("not_planned"), close("completed", {intake: "duplicate"})])
    assert.deepEqual([row.status, row.completed_at], ["closed", null]);
  for (const reason of ["completed", null])
    assert.deepEqual([close(reason).status, close(reason).completed_at], ["completed", "2026-01-02T00:00:00Z"]);
});

test("a completed row corrected to a duplicate loses completed_at on the row, history and card", () => {
  const closed_at = "2026-01-02T00:00:00Z";
  const event = (state_reason, updated_at) => ({conclusion: "closed", repository: {full_name: "org/repo"},
    issue: {number: 1, state: "closed", state_reason, labels: ["done:pr-1"], closed_at, updated_at}});
  const completed = applyIssue(null, event("completed", "t1"), closed_at, () => null);
  assert.equal(completed.completed_at, closed_at);
  const corrected = applyIssue(completed, event("duplicate", "t2"), closed_at, () => null);
  assert.deepEqual([corrected.status, corrected.completed_at], ["closed", null]);
  assert.equal(corrected.history.at(-1).status, "closed");
  assert.deepEqual([toIssueCard(corrected).status, toIssueCard(corrected).completed_at], ["closed", null]);
});
