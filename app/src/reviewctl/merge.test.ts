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
  approval: { base_sha: BASE, head_sha: head, verification: "post-approval-threads-and-live-state", verified_evidence_sha256: "d" },
});
const live = (over: Record<string, unknown> = {}) => ({
  state: "OPEN", isDraft: false, baseRefOid: BASE, headRefOid: HEAD, changedFiles: 1,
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
