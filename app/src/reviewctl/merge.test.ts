import { describe, expect, it } from "bun:test";
import { mergeCandidate, mergeRows } from "./merge.ts";

const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);
const url = "https://github.com/o/r/pull/1";
const row = (head = HEAD) => ({
  url,
  status: "approved",
  evidence_sha256: "d",
  approval: { base_sha: BASE, head_sha: head, verification: "post-approval-threads-and-live-state", verified_evidence_sha256: "d" },
});
const live = (over: Record<string, unknown> = {}) => ({
  state: "OPEN", isDraft: false, baseRefOid: BASE, headRefOid: HEAD, mergeStateStatus: "CLEAN", ...over,
});
const ok = { returncode: 0, stdout: "", stderr: "" };

describe("mergeCandidate", () => {
  it("accepts a verified approval on a clean PR", () => expect(mergeCandidate(row(), live())).toBeNull());
  it("waits on a blocked PR", () => expect(mergeCandidate(row(), live({ mergeStateStatus: "BLOCKED" }))).toBe("mergeStateStatus BLOCKED"));
  it("refuses a head pushed after approval", () =>
    expect(mergeCandidate(row("c".repeat(40)), live())).toBe("approval not verified for the live head"));
  it("skips drafts and closed PRs", () => {
    expect(mergeCandidate(row(), live({ isDraft: true }))).toBe("draft");
    expect(mergeCandidate(row(), live({ state: "MERGED" }))).toBe("state MERGED");
  });
});

describe("mergeRows", () => {
  it("merges only approved rows, pinned to the approved head", () => {
    const calls: string[][] = [];
    const out = mergeRows([row(), { ...row(), url: "x", status: "queued" }], () => live(), (u, m, h) => {
      calls.push([u, m, h]);
      return ok;
    });
    expect(calls).toEqual([[url, "--squash", HEAD]]);
    expect(out).toEqual([{ url, result: "merged", method: "squash" }]);
  });
  it("falls back to a method the repository allows", () => {
    const methods: string[] = [];
    const out = mergeRows([row()], () => live(), (_u, m) => {
      methods.push(m);
      return m === "--rebase" ? ok : { returncode: 1, stdout: "", stderr: "Squash merges are not allowed on this repository." };
    });
    expect(methods).toEqual(["--squash", "--rebase"]);
    expect(out[0]).toEqual({ url, result: "merged", method: "rebase" });
  });
  it("stops on other failures", () => {
    const out = mergeRows([row()], () => live(), () => ({ returncode: 1, stdout: "", stderr: "Head branch was modified" }));
    expect(out[0]).toEqual({ url, result: "fail", reason: "Head branch was modified" });
  });
});
