import { expect, test } from "bun:test";
import { ALL_STATUSES } from "../../packages/core/src/pr.ts";
import type { ScopeExcluder } from "../../packages/core/src/review-target.ts";
import { NEXT_ACTOR, targets } from "./queue.ts";

const url = "https://github.com/example-org/repo/pull/1", head = "a".repeat(40), base = "b".repeat(40);
const at = "2026-12-26T01:00:00Z";
const live = { url, state: "OPEN", isDraft: false, headRefOid: head, baseRefOid: base, updatedAt: at, checks: [] as object[] };
const excluded: ScopeExcluder = Object.assign(() => false, { ownedScopes: new Set(["team"]) });
const poller = { source: "review-poller", scope: "team", observed_at: at };
const askedBy: Record<string, object> = {
  owned: { intake: poller },
  github: { review_request: { active: true, reviewer: "me", observed_at: at } },
  task: { ask: { task: "t", at } },
  user: { review_requests: [{ source: "user", strength: "required", active: true, at }] },
};
const row = (asked: object, over: object = {}) => ({ url, status: "changes_requested", relevance: { verdict: "relevant" }, live, evidence_sha256: "e", ...asked, ...over });
const jobs = (r: object) => targets([r], excluded, new Set(["me"]));
const submitted = {
  live: { ...live, reviewDecision: "CHANGES_REQUESTED", changeRequestReviews: [{ login: "me", id: "CR", body_sha256: "body", submitted_at: at, commit: head }] },
  change_request: { request_generation: 0, base_sha: base, head_sha: head, standing_login: "me", review_node_id: "CR", body_sha256: "body", submitted_at: at, write_outcome: "confirmed", verification: "confirmed" },
};

test.each(Object.entries(askedBy))("asked by %s: a recommendation that never reached GitHub stays my work", (_, asked) => {
  for (const status of ALL_STATUSES.filter((s) => NEXT_ACTOR[s] === "me")) expect(jobs(row(asked, { status }))).toMatchObject([{ url, requested: true }]);
  const ci = (state: string) => row(asked, { status: "waiting_ci", live: { ...live, checks: [{ name: "build", state }] } });
  expect(jobs(ci("pending"))).toEqual([]);
  expect(jobs(ci("failure"))).toHaveLength(1);
});

test.each(Object.entries(askedBy))("asked by %s: a verdict verified on the current head ends it, one on an older head does not", (_, asked) => {
  expect(jobs(row(asked, submitted))).toEqual([]);
  expect(jobs(row(asked, { ...submitted, change_request: { ...submitted.change_request, head_sha: "c".repeat(40) } }))).toHaveLength(1);
  expect(jobs(row(asked, { ...submitted, change_request: { ...submitted.change_request, write_outcome: "unknown" } }))).toHaveLength(1);
});

test("nobody asked, a draft or a finished PR: no run starts", () => {
  expect(jobs(row({ intake: { ...poller, scope: "other" } }))).toEqual([]);
  for (const over of [{ isDraft: true }, { state: "MERGED" }, { state: "CLOSED" }]) expect(jobs(row(askedBy.owned!, { live: { ...live, ...over } }))).toEqual([]);
});
