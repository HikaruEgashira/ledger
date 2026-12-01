import { describe, expect, it } from "bun:test";
import { type Api, deploymentRows } from "./deployments.ts";

const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);
const OTHER = "c".repeat(40);
const url = "https://github.com/example-org/r/pull/1";
const row = (head = HEAD, status = "approved") => ({
  url,
  status,
  evidence_sha256: "d",
  approval: { base_sha: BASE, head_sha: head, verification: "post-approval-threads-and-live-state", verified_evidence_sha256: "d", review_url: "rv" },
});
const live = (over: Record<string, unknown> = {}) => ({ state: "OPEN", isDraft: false, baseRefOid: BASE, headRefOid: HEAD, ...over });
const viewOf = (l: Record<string, unknown>) => () => ({ live: l, defaultMethod: "SQUASH" });
const env = (name: string, id: number, can = true) => ({ environment: { id, name }, current_user_can_approve: can });

function fakeApi(runs: object[], pending: Record<number, object[]>) {
  const posts: { path: string; body: any }[] = [];
  const api: Api = (args, input) => {
    const path = args.at(-1)!;
    if (input !== undefined) {
      posts.push({ path, body: JSON.parse(input) });
      return "[]";
    }
    const m = path.match(/runs\/(\d+)\/pending_deployments$/);
    if (m) return JSON.stringify(pending[Number(m[1])] ?? []);
    return JSON.stringify({ workflow_runs: runs });
  };
  return { api, posts };
}
const ENVS = new Set(["review-gate"]);

describe("deploymentRows", () => {
  it("approves only listed environments on pull_request runs for the verified head", () => {
    const { api, posts } = fakeApi(
      [
        { id: 1, head_sha: HEAD, event: "pull_request", html_url: "run1" },
        { id: 2, head_sha: OTHER, event: "pull_request" },
        { id: 3, head_sha: HEAD, event: "pull_request_target" },
      ],
      { 1: [env("review-gate", 10), env("production", 11), env("review-gate", 12, false)], 2: [env("review-gate", 20)], 3: [env("review-gate", 30)] },
    );
    const out = deploymentRows([row()], ENVS, viewOf(live()), api);
    expect(posts).toEqual([
      { path: "repos/example-org/r/actions/runs/1/pending_deployments", body: { environment_ids: [10], state: "approved", comment: `ledger approved ${HEAD} (rv)` } },
    ]);
    expect(out).toEqual([{ url, result: "deployment-approved", run: "run1", environments: ["review-gate"] }]);
  });

  it("does nothing when the live head moved past the approval, or the PR is closed or draft", () => {
    for (const [r, l] of [
      [row(OTHER), live()],
      [row(), live({ state: "MERGED" })],
      [row(), live({ isDraft: true })],
    ] as const) {
      const { api, posts } = fakeApi([{ id: 1, head_sha: HEAD, event: "pull_request" }], { 1: [env("review-gate", 10)] });
      expect(deploymentRows([r], ENVS, viewOf(l), api)).toEqual([]);
      expect(posts).toEqual([]);
    }
  });

  it("skips rows without an approval and reports API failures per row", () => {
    const api: Api = () => {
      throw new Error("boom");
    };
    expect(deploymentRows([{ url, status: "queued" }, row()], ENVS, viewOf(live()), api)).toEqual([{ url, result: "fail", reason: "boom" }]);
  });

  it("keeps the record of runs already approved when a later run fails", () => {
    const { api: base, posts } = fakeApi(
      [{ id: 1, head_sha: HEAD, event: "pull_request", html_url: "run1" }, { id: 2, head_sha: HEAD, event: "pull_request", html_url: "run2" }],
      { 1: [env("review-gate", 10)], 2: [env("review-gate", 20)] },
    );
    const api: Api = (args, input) => {
      if (input !== undefined && args.at(-1)!.includes("/runs/2/")) throw new Error("422");
      return base(args, input);
    };
    expect(deploymentRows([row()], ENVS, viewOf(live()), api)).toEqual([
      { url, result: "deployment-approved", run: "run1", environments: ["review-gate"] },
      { url, result: "fail", run: "run2", reason: "422" },
    ]);
    expect(posts.length).toBe(1);
  });
});
