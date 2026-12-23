import { describe, expect, it } from "bun:test";
import { type Api, deploymentRows } from "./deployments.ts";

const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);
const OTHER = "c".repeat(40);
const url = "https://github.com/example-org/r/pull/1";
const row = (head = HEAD, status = "approved") => ({
  url,
  status,
  relevance: { verdict: "relevant" },
  evidence_sha256: "d",
  approval: { base_sha: BASE, head_sha: head, standing_login: "me", review_id: "PRR_mine", verification: "post-approval-threads-and-live-state", verified_evidence_sha256: "d", review_url: "rv" },
});
const live = (over: Record<string, unknown> = {}) => ({ latestReviews: [{ id: "PRR_mine", author: { login: "me" }, state: "APPROVED", commit: { oid: HEAD } }], state: "OPEN", isDraft: false, baseRefOid: BASE, headRefOid: HEAD, ...over });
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
    expect(out).toEqual([
      { url, result: "skip", run: "run1", environments: ["production"], reason: "environment not in deployment_environments" },
      { url, result: "skip", run: "run1", environments: ["review-gate"], reason: "deployment_app cannot approve this environment" },
      { url, result: "deployment-approved", run: "run1", environments: ["review-gate"], stage: "approved" },
    ]);
  });

  it("opens a gate for a waiting_ci row whose diff was reviewed on the live head", () => {
    const waiting = { url, status: "waiting_ci", relevance: { verdict: "relevant" }, evidence_sha256: "digest", decision: { action: "wait_ci", evidence_sha256: "digest", head_sha: HEAD, base_sha: BASE }, live: live() };
    const { api, posts } = fakeApi([{ id: 1, head_sha: HEAD, event: "pull_request", html_url: "run1" }], { 1: [env("review-gate", 10)] });
    expect(deploymentRows([waiting], ENVS, viewOf(live()), api)).toEqual([{ url, result: "deployment-approved", run: "run1", environments: ["review-gate"], stage: "reviewed" }]);
    expect(posts[0].body.comment).toBe(`ledger reviewed the diff of ${HEAD}; only CI is outstanding`);
  });

  it("does not open a gate for waiting_ci without a wait_ci decision or after the head moved", () => {
    for (const r of [
      { url, status: "waiting_ci", live: { headRefOid: HEAD } },
      { url, status: "waiting_ci", decision: { action: "wait_ci" }, live: { headRefOid: OTHER } },
      { url, status: "waiting_ci", decision: { action: "changes_requested" }, live: { headRefOid: HEAD } },
    ]) {
      const { api, posts } = fakeApi([{ id: 1, head_sha: HEAD, event: "pull_request" }], { 1: [env("review-gate", 10)] });
      expect(deploymentRows([r], ENVS, viewOf(live()), api)).toEqual([]);
      expect(posts).toEqual([]);
    }
  });

  it("re-runs a run cancelled before any job started, once", () => {
    const waiting = { url, status: "waiting_ci", relevance: { verdict: "relevant" }, evidence_sha256: "digest", decision: { action: "wait_ci", evidence_sha256: "digest", head_sha: HEAD, base_sha: BASE }, live: live() };
    const posts: string[] = [];
    const api: Api = (args, input) => {
      const path = args.at(-1)!;
      if (input !== undefined) { posts.push(path); return "{}"; }
      if (path.includes("status=waiting")) return JSON.stringify({ workflow_runs: [] });
      if (path.includes("status=completed")) return JSON.stringify({ workflow_runs: [
        { id: 7, head_sha: HEAD, event: "pull_request", conclusion: "cancelled", run_attempt: 1, html_url: "run7" },
        { id: 8, head_sha: HEAD, event: "pull_request", conclusion: "cancelled", run_attempt: 2 },
        { id: 9, head_sha: HEAD, event: "pull_request", conclusion: "cancelled", run_attempt: 1 },
      ] });
      if (path.endsWith("/runs/7/jobs")) return JSON.stringify({ jobs: [{ conclusion: "cancelled", steps: [] }] });
      if (path.endsWith("/runs/9/jobs")) return JSON.stringify({ jobs: [{ conclusion: "cancelled", steps: [{ name: "x" }] }] });
      return "{}";
    };
    expect(deploymentRows([waiting], ENVS, viewOf(live()), api)).toEqual([
      { url, result: "deployment-rerun", run: "run7", reason: "cancelled before any job started (approval likely expired)" },
    ]);
    expect(posts).toEqual(["repos/example-org/r/actions/runs/7/rerun"]);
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
      { url, result: "deployment-approved", run: "run1", environments: ["review-gate"], stage: "approved" },
      { url, result: "fail", run: "run2", reason: "422" },
    ]);
    expect(posts.length).toBe(1);
  });
});
