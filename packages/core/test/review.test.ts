import { test } from "bun:test";
import assert from "node:assert/strict";
import {
  applyReview,
  applyRelease,
  answerRow,
  decisionCard,
  needsReview,
  toReviewCard,
} from "../src/index.ts";

test("owner answers stay bound to a head across review and delivery", () => {
  const repository = { full_name: "org/repo", id: 7 };
  const pr = {
    state: "open",
    head_sha: "a",
    number: 3,
    url: "pr",
    author: "owner",
  };
  const row = applyReview(
    null,
    { pr, repository, conclusion: "review_requested" },
    "t0",
  );
  assert.equal(needsReview(null, row), true);
  const pending = {
    ...row,
    status: "escalation",
    evidence_sha256: "previous",
  };
  assert.equal(
    typeof answerRow(pending, { head: "old", choice: "Retry" }, "owner"),
    "string",
  );
  const { next, record } = answerRow(
    pending,
    { head: "a", choice: "Hold" },
    "owner",
    "t1",
  );
  assert.equal(decisionCard(next).held, true);
  assert.equal(record.evidence_sha256, "previous");
  const changed = applyReview(
    next,
    { pr: { ...pr, head_sha: "b" }, repository, conclusion: "synchronize" },
    "t2",
  );
  assert.equal(changed.evidence_sha256, undefined);
  assert.equal(next.evidence_sha256, "previous");
  const merged = applyReview(
    changed,
    {
      pr: { ...pr, merged: true, merge_commit_sha: "m" },
      repository,
      conclusion: "closed",
    },
    "t3",
  );
  const done = applyRelease(
    merged,
    { repository, release: { state: "success", sha: "m" } },
    "t4",
  );
  assert.equal(toReviewCard(done).completed_at, "t4");
  assert.equal(applyRelease(done, { repository }, "t5"), null);
});

test("deployment success preserves legacy merge metadata without inferring completion", () => {
  const row = {
    repository: "org/repo",
    status: "merged_waiting_release",
    delivery: { merge: { merged_at: "t0" }, legacy: true },
  };
  const release = {
    source: "deployment_status",
    state: "success",
    sha: "a",
    id: 4,
    url: "deployment",
  };
  const next = applyRelease(
    row,
    { repository: { full_name: row.repository }, release },
    "t1",
  );
  assert.equal(next.status, "release_in_progress");
  assert.deepEqual(next.delivery.merge, row.delivery.merge);
  assert.equal(next.delivery.legacy, true);
  assert.deepEqual(next.delivery.release, { ...release, at: "t1" });
});

test("the first event carrying a new head invalidates old approval regardless of delivery order", () => {
  const pr = { state: "open", head_sha: "b" };
  for (const order of [["review_requested", "synchronize"], ["synchronize", "review_requested"], ["review_request_removed", "synchronize"]]) {
    const old = { status: "approved", live: { head_sha: "a" }, approval: { verification: "verified" }, decision: { action: "approve" } };
    const first = applyReview(old, { pr, conclusion: order[0] });
    assert.equal(needsReview(old, first), true);
    const next = applyReview(first, { pr, conclusion: order[1] });
    assert.equal(needsReview(first, next), false);
    assert.equal(next.status, "queued");
    assert.equal(next.approval.verification, "pending");
    assert.equal(next.decision, undefined);
    assert.equal(applyReview({ ...old, status: "completed" }, { pr, conclusion: order[0] }).status, "completed");
  }
});
