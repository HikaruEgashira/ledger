import { describe, expect, it } from "bun:test";
import { authorTurn, plan, targets } from "../queue.ts";
import { runGate, runPolicy } from "../lib/run-budget.ts";
import { applyLive, authorRepliedAt, handOffReview, pendingHandoff, repeatsChangeRequest } from "./core.ts";

const URL = "https://github.com/example-org/x/pull/1";
const A = "a".repeat(40);
const B = "b".repeat(40);
const ASKED = "2026-12-01T00:00:00Z";
const LATER = "2026-12-02T00:00:00Z";
const live = (authorRepliedAt: string | null, updatedAt = LATER) => ({
  url: URL, baseRefOid: A, headRefOid: B, state: "OPEN", isDraft: false, checks: [], updatedAt, authorRepliedAt,
  changeRequestReviews: [{ login: "me", id: "CR", commit: B, body_sha256: "body", submitted_at: ASKED }],
  reviewDecision: "CHANGES_REQUESTED", latestReviews: [{ author: { login: "me" }, state: "CHANGES_REQUESTED" }],
});
const row = (): Record<string, any> => ({
  url: URL, status: "changes_requested", evidence_path: null, evidence_sha256: null,
  change_request: { standing_login: "me", review_node_id: "CR", body_sha256: "body", base_sha: A, head_sha: B, submitted_at: ASKED, write_outcome: "confirmed", verification: "confirmed" },
  live: live(null, ASKED),
});
const names = (r: Record<string, any>, l: unknown) => applyLive(r, l).map((e) => e.event);

describe("a reply to my change request", () => {
  it("queues the row once per reply", () => {
    const r = row();
    expect(names(r, live(LATER))).toContain("AUTHOR_REPLIED");
    expect(r.status).toBe("queued");
    r.status = "changes_requested";
    expect(names(r, live(LATER))).not.toContain("AUTHOR_REPLIED");
  });
  it("ignores other activity and replies older than the request", () => {
    expect(names(row(), live(null))).not.toContain("AUTHOR_REPLIED");
    expect(names(row(), live("2026-11-30T00:00:00Z"))).not.toContain("AUTHOR_REPLIED");
  });
  it("ends the author's turn", () => {
    const me = new Set(["me"]);
    expect(authorTurn({ ...row(), live: live(null) }, me)).toBe(true);
    expect(authorTurn({ ...row(), live: live(LATER) }, me)).toBe(false);
  });
  it("counts only what the author wrote, in reviews and comments", () => {
    const author = { login: "dev" };
    expect(authorRepliedAt({
      author,
      reviews: [{ author, submittedAt: ASKED }, { author: { login: "bot" }, submittedAt: "2026-12-05T00:00:00Z" }],
      comments: [{ author, createdAt: LATER }],
    })).toBe(LATER);
    expect(authorRepliedAt({ author, reviews: [], comments: [] })).toBeNull();
  });
});

it("hands a second change request on, except for failed CI on a new head", () => {
  expect(repeatsChangeRequest(row(), ["review evidence requests changes"])).toBe(true);
  expect(repeatsChangeRequest(row(), ["failed checks: build"])).toBe(true);
  expect(repeatsChangeRequest({ ...row(), live: { ...live(LATER), headRefOid: A } }, ["failed checks: build"])).toBe(false);
  expect(repeatsChangeRequest({}, ["review evidence requests changes"])).toBe(false);
});

describe("a handed-off second change request", () => {
  const none = () => false;
  const asked = (): Record<string, any> => ({ ...row(), live: live(LATER), relevance: { verdict: "relevant" }, review_request: { active: true, reviewer: "me", observed_at: LATER } });
  const handOver = (r: Record<string, any>) => {
    let saved = 0;
    expect(() => handOffReview(r, "why", () => { saved++; }, () => { throw new Error("handed off"); })).toThrow("handed off");
    expect(saved).toBe(1);
    return r;
  };

  it("keeps the job for the escalate runner while the row still says changes_requested", () => {
    const r = handOver(asked());
    expect(r.status).toBe("changes_requested");
    const [t] = targets([r]);
    expect(t).toMatchObject({ url: URL, requested: true, escalate: true });
    const job = { ...t!, state: "running" as const, attempts: 0, enqueued_at: ASKED, exit_code: 1, escalate: true };
    expect(plan({ [URL]: job }, [t!], 0, none).queue[URL]).toMatchObject({ state: "waiting", escalate: true });
    // PR activity during the run rebuilds the job.
    expect(plan({ [URL]: { ...job, updated: "older" } }, [t!], 0, none).queue[URL]).toMatchObject({ attempts: 1, escalate: true });
  });
  it("ends with my next verdict or a new head or base", () => {
    const r = handOver(asked());
    const later = "2099-01-01T00:00:00Z";
    expect(pendingHandoff(r)).toBe(true);
    expect(pendingHandoff({ ...r, change_request: { ...r.change_request, submitted_at: later } })).toBe(false);
    expect(pendingHandoff({ ...r, approval: { approved_at: later } })).toBe(false);
    expect(pendingHandoff({ ...r, live: { ...r.live, headRefOid: A } })).toBe(false);
    expect(pendingHandoff({ ...r, live: { ...r.live, baseRefOid: B } })).toBe(false);
  });
  it("stays out of the queue without a hand-off", () => {
    const r = asked();
    handOffReview(r, "why", () => {}, () => {});
    expect(r.handoff).toBeUndefined();
    expect(targets([r])).toEqual([]);
  });
});

describe("a reply on a PR an owned scope asks me to review", () => {
  const NOW = Date.parse("2026-12-02T01:00:00Z");
  const owned = Object.assign(() => false, { ownedScopes: new Set(["team"]) });
  const reviewed = (over: Record<string, any> = {}): Record<string, any> => ({
    ...row(), status: "queued", relevance: { verdict: "relevant" }, intake: { source: "review-poller", scope: "team", mode: "trusted-exact-url" },
    live: { ...live(LATER), headRefOid: A, author: { login: "dev" }, ...over },
  });
  const target = (r: Record<string, any>) => targets([r], owned, new Set(["me"]))[0]!;
  const starts = [1, 2, 3].map((h) => ({ event: "start" as const, at: new Date(NOW - h * 3_600_000).toISOString(), url: URL, head: B, kind: "review" }));
  const hold = (t: any, runs: any[] = starts) => runGate(runs, runPolicy({}), NOW)({ ...t, enqueued_at: ASKED });

  it("jumps the burst cap once per reply", () => {
    const t = target(reviewed());
    expect(t.requested).toBe(true);
    expect(hold(t)).toBeNull();
    const answered = [...starts, { ...starts[0]!, at: new Date(NOW - 1000).toISOString(), trigger: t.trigger }];
    expect(hold(t, answered)).toBe("burst_cap");
    expect(hold(target(reviewed({ authorRepliedAt: "2026-12-02T00:30:00Z" })), answered)).toBeNull();
  });
  it("keeps the cap without a reply and for a bot author", () => {
    expect(hold(target(reviewed({ authorRepliedAt: null })))).toBe("burst_cap");
    expect(hold(target(reviewed({ author: { login: "app/renovate" } })))).toBe("burst_cap");
  });
});
