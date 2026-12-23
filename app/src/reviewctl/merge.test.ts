import { describe, expect, it } from "bun:test";
import { mergeCandidate, mergeRows } from "./merge.ts";

const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);
const url = "https://github.com/example-org/r/pull/1";
const row = (head = HEAD) => ({
  url,
  status: "approved",
  relevance: { verdict: "relevant" },
  evidence_sha256: "d",
  approval: { base_sha: BASE, head_sha: head, standing_login: "me", review_id: "PRR_mine", verification: "post-approval-threads-and-live-state", verified_evidence_sha256: "d" },
});
const live = (over: Record<string, unknown> = {}) => ({
  latestReviews: [{ id: "PRR_mine", author: { login: "me" }, state: "APPROVED", commit: { oid: HEAD } }], state: "OPEN", isDraft: false, baseRefOid: BASE, headRefOid: HEAD, changedFiles: 1,
  mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", autoMergeRequest: null, ...over,
});
const viewOf = (l: Record<string, unknown>) => () => ({ live: l, defaultMethod: "SQUASH" });

describe("mergeCandidate", () => {
  it("accepts a verified approval", () => expect(mergeCandidate(row(), live())).toBeNull());
  it("refuses a head pushed after approval", () =>
    expect(mergeCandidate(row("c".repeat(40)), live())).toBe("approval not verified for the live head"));
  it("skips drafts and closed PRs", () => {
    expect(mergeCandidate(row(), live({ isDraft: true }))).toBe("draft");
    expect(mergeCandidate(row(), live({ state: "MERGED" }))).toBe("state MERGED");
  });
});

describe("mergeRows", () => {
  it("never lands a row no agent judged relevant", () => {
    const calls: unknown[][] = [];
    const { relevance, ...unjudged } = row();
    expect(mergeRows([unjudged], viewOf(live()), (...a) => void calls.push(a))).toEqual([]);
    expect(calls).toEqual([]);
  });
  it("merges a ready approved PR now, pinned to the approved head", () => {
    const calls: unknown[][] = [];
    const out = mergeRows([row(), { url: "x", status: "queued" }], viewOf(live()), (...a) => void calls.push(a));
    expect(calls).toEqual([[url, HEAD, "--squash", true]]);
    expect(out).toEqual([{ url, result: "merged", method: "squash" }]);
  });
  it("lands a queued row whose verified approval still matches the live head", () => {
    const calls: unknown[][] = [];
    mergeRows([{ ...row(), status: "queued" }, { ...row("c".repeat(40)), url: "y", status: "queued" }], viewOf(live()), (...a) => void calls.push(a));
    expect(calls).toEqual([[url, HEAD, "--squash", true]]);
  });
  it("enables auto-merge while checks are pending", () => {
    const calls: unknown[][] = [];
    const out = mergeRows([row()], viewOf(live({ mergeStateStatus: "BLOCKED" })), (...a) => void calls.push(a));
    expect(calls).toEqual([[url, HEAD, "--squash", false]]);
    expect(out[0]).toEqual({ url, result: "auto-merge", method: "squash" });
  });
  it("leaves an already-enabled auto-merge alone", () => {
    const out = mergeRows([row()], viewOf(live({ mergeStateStatus: "BLOCKED", autoMergeRequest: { enabledAt: "t" } })), () => {
      throw new Error("must not land");
    });
    expect(out[0]).toEqual({ url, result: "skip", reason: "auto-merge already enabled" });
  });
  it("reports a failed merge", () => {
    const out = mergeRows([row()], viewOf(live()), () => {
      throw new Error("gh pr failed: Head branch was modified");
    });
    expect(out[0]).toEqual({ url, result: "fail", reason: "gh pr failed: Head branch was modified" });
  });
});

import { bindStandingApproval } from "./commands.ts";
import { deliveryPlanDigest, standingApproval } from "./core.ts";

describe("standing GitHub approval after the live gates pass", () => {
  const at = "2026-11-29T00:00:00Z";
  const review = { id: "PRR_1", state: "APPROVED", author: { login: "Me" }, commit: { oid: HEAD }, submittedAt: at };
  const artifact = { reviewed_at: at, review_threads: { verified_at: at }, delivery: { release: { mode: "not_applicable" } } };
  const current = { ...live(), updatedAt: at, latestReviews: [{ ...review, id: "", commit: { oid: "" } }], reviews: [review] };
  const selves = new Set(["me"]);
  it.each([undefined, BASE, "c".repeat(40)])("binds previous base %s or a pre-generation row without posting", (base) => {
    const r: Record<string, any> = { ...row(), approval: base ? { ...row().approval, base_sha: base } : undefined,
      live: current, ...(base ? { request_generation: 2 } : {}) };
    const standing = standingApproval(r, selves)!;
    expect(standing.id).toBe(review.id);
    bindStandingApproval(r, { failed: 0 }, { ...artifact, request_generation: r.request_generation }, standing);
    expect(r.approval).toMatchObject({ review_id: review.id, base_sha: BASE, head_sha: HEAD, verified_evidence_sha256: "d",
      delivery_plan_sha256: deliveryPlanDigest(artifact.delivery), request_generation: base ? 2 : 0 });
    const view = { ...live(), updatedAt: at, latestReviews: { nodes: [review] } };
    expect(mergeCandidate(r, view)).toBeNull();
    for (const change of [
      { updatedAt: "later" }, { baseRefOid: "changed" }, { headRefOid: "changed" },
      { latestReviews: { nodes: [] } }, { latestReviews: { nodes: [{ ...review, state: "DISMISSED" }] } },
      { latestReviews: { nodes: [{ ...review, id: "other" }] } }, { latestReviews: { nodes: [{ ...review, commit: { oid: "old" } }] } },
      { latestReviews: { nodes: [review, { state: "CHANGES_REQUESTED", author: { login: "peer" } }] } },
    ]) expect(mergeCandidate(r, { ...view, ...change })).not.toBeNull();
  });
  it("rejects a missing ID, stale reads and a revoked approval", () => {
    const r = { ...row(), live: current };
    expect(() => bindStandingApproval(r, {}, artifact, { ...review, id: "" })).toThrow();
    expect(() => bindStandingApproval(r, {}, { ...artifact, reviewed_at: "2026-11-28T00:00:00Z" }, review)).toThrow();
    expect(standingApproval({ live: { ...current, reviews: [review, { ...review, state: "DISMISSED" }] } }, selves)).toBeUndefined();
  });
});

it("checks a REST receipt against its GitHub node, rejecting dismissed and unbound legacy approvals", () => {
  const receipt = { ...row().approval, review_id: 42, review_node_id: "PRR_mine" };
  const saved = JSON.parse(JSON.stringify({ ...row(), approval: receipt }));
  expect(mergeCandidate(saved, live())).toBeNull();
  for (const change of [{ state: "DISMISSED" }, { id: "new" }, { author: { login: "peer" } }]) {
    expect(mergeCandidate(saved, live({ latestReviews: [{ ...live().latestReviews[0], ...change }] }))).not.toBeNull();
  }
  delete saved.approval.standing_login;
  expect(mergeCandidate(saved, live())).not.toBeNull();
});

import { bindLegacyReviews } from "./core.ts";
import { verifiedStage } from "./deployments.ts";
import { settledReview } from "../task-reviews.ts";
it("binds pre-node-ID approvals on refresh and shares revocation across task, deployment and merge", () => {
  const at = "2026-12-15T10:00:00Z";
  for (const verification of ["pending", "post-approval-threads-and-live-state"]) {
    const r = JSON.parse(JSON.stringify(row()));
    r.approval = { ...r.approval, standing_login: undefined, verification, approved_at: at, review_id: 42 };
    const mine = { ...live().latestReviews[0], submittedAt: at };
    r.live = live({ latestReviews: [mine] });
    bindLegacyReviews(r, r.live, new Set(["me"]));
    expect(r.approval.review_node_id).toBe(mine.id);
    const saved = JSON.parse(JSON.stringify(r));
    for (const state of ["APPROVED", "DISMISSED"]) {
      saved.live.latestReviews = [{ ...mine, state }];
      const ok = state === "APPROVED" && verification !== "pending";
      expect(mergeCandidate(saved, saved.live) === null).toBe(ok);
      expect(verifiedStage(saved, saved.live)).toBe(ok ? "approved" : null);
      expect(settledReview(saved)).toBe(ok ? "approved" : null);
    }
  }
});
