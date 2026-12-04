import assert from "node:assert/strict";
import test from "node:test";
import { fromLegacyLearned, holdActive, invalidate, labelHolds, PRE_MERGE, route, tierFor } from "../dist/index.js";

const policy = { ladder: ["haiku", "default"], default: "default", effort: "high", promote: { min: 10, rate: 0.9 }, demote: { min: 5, rate: 0.7 }, cooldown_days: 14,
  scopes: { watched: { model: "haiku" } } };

test("ledger effort and remote route fallback live together", () => {
  assert.deepEqual(tierFor("watched", {}, policy), { model: "haiku", seed: "haiku", source: "seed", effort: "high" });
  assert.deepEqual(route("Watched X", {}, policy), { model: "default", fallback: "default", reason: "tier:watched-x:seed", effort: "high" });
});

test("ledger legacy learned entries convert to the unified shape", () => {
  const l = fromLegacyLearned({ a: { tier: null, at: "t", reason: "demote: x" }, b: { tier: { model: "haiku" }, at: "t", reason: "promote" } }, "default");
  assert.deepEqual(l, { a: { model: "default", at: "t", reason: "demote: x" }, b: { model: "haiku", at: "t", reason: "promote" } });
});

test("invalidate matches the remote host", () => {
  const r = invalidate({ status: "approved", decision: {}, evidence_sha256: "x", ci_completed: {}, approval: { by: "a" } }, "HEAD_CHANGED");
  assert.deepEqual(r, { status: "queued", last_event: "HEAD_CHANGED", approval: { by: "a", verification: "pending" } });
  assert.ok(PRE_MERGE.has("approved") && !PRE_MERGE.has("merged_waiting_release"));
});

test("holds expire, follow the head, and come from labels", () => {
  assert.equal(holdActive({ key: "k", reason: "lease", by: "host", at: "", until: new Date(10).toISOString() }, 20), false);
  assert.equal(holdActive({ key: "k", reason: "owner_hold", by: "human", at: "", head_sha: "a" }, 0, "b"), false);
  assert.deepEqual(labelHolds("k", ["Factory:Paused"], "t").map((h) => h.reason), ["human_label"]);
});
