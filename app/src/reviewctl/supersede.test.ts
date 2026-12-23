import { describe, expect, it } from "bun:test";
import { changeRequestSuperseded } from "./commands.ts";
import { changeRequestActive, standingChangeRequests } from "./core.ts";

const OLD = "a".repeat(40);
const NEW = "b".repeat(40);

const mine = { login: "me", id: "CR", body_sha256: "body", submitted_at: "2026-12-16T07:05:00Z", commit: OLD };
const row = (head = OLD): Record<string, any> => ({
  status: "changes_requested",
  change_request: { standing_login: "me", review_node_id: mine.id, body_sha256: mine.body_sha256, submitted_at: mine.submitted_at, head_sha: head, verification: "confirmed", write_outcome: "confirmed" },
});
const live = (reviews: unknown, head = NEW) => ({
  reviewDecision: "CHANGES_REQUESTED",
  headRefOid: head,
  changeRequestReviews: reviews,
});

describe("changeRequestActive", () => {
  it("treats own old-head request as superseded", () =>
    expect(changeRequestActive(row(), live([mine]))).toBe(false));
  it("keeps same-head request active", () =>
    expect(changeRequestActive(row(), live([mine], OLD))).toBe(true));
  it("lets a re-review recorded after my same-head request supersede it", () => {
    const r = { ...row(OLD), change_request: { ...row(OLD).change_request, submitted_at: "2026-12-16T07:05:00Z" } };
    const l = live([mine], OLD);
    const at = (iso: string) => Date.parse(iso) * 1000;
    expect(changeRequestActive(r, l, at("2026-12-16T07:30:00Z"))).toBe(false);
    expect(changeRequestActive(r, l, at("2026-12-16T07:00:00Z"))).toBe(true);
    expect(changeRequestActive(r, l)).toBe(true);
    expect(changeRequestActive(r, live([mine, { login: "x", commit: OLD }], OLD), at("2026-12-16T07:30:00Z"))).toBe(true);
    expect(changeRequestActive({ change_request: { ...row(OLD).change_request, submitted_at: undefined } }, l, at("2026-12-16T07:30:00Z"))).toBe(true);
  });
  it("keeps other reviewer request active", () =>
    expect(
      changeRequestActive(
        row(),
        live([
          mine,
          { login: "x", commit: NEW },
        ]),
      ),
    ).toBe(true));
  it("treats a review agent's old-commit request as advisory", () => {
    const bot = { login: "coderabbitai", commit: OLD };
    expect(changeRequestActive({}, live([bot]), undefined, ["CodeRabbit"])).toBe(false);
    expect(changeRequestActive({}, live([bot], OLD), undefined, ["CodeRabbit"])).toBe(true);
    expect(changeRequestActive({}, live([bot, { login: "x", commit: OLD }]), undefined, ["CodeRabbit"])).toBe(true);
    expect(changeRequestActive(row(), live([mine, bot]), undefined, ["CodeRabbit"])).toBe(false);
  });
  it("keeps unknown review data active", () => {
    expect(changeRequestActive(row(), live(null))).toBe(true);
    expect(changeRequestActive(row(), live([]))).toBe(true);
  });
});

describe("standingChangeRequests", () => {
  const review = (state: string, at: string) => ({
    state,
    submittedAt: at,
    author: { login: "me" },
    commit: { oid: OLD },
  });
  it("lets the latest decisive review win", () =>
    expect(
      standingChangeRequests([
        review("CHANGES_REQUESTED", "2026-01-01"),
        review("COMMENTED", "2026-01-02"),
      ]),
    ).toMatchObject([{ login: "me", commit: OLD, submitted_at: "2026-01-01" }]));
  it.each(["DISMISSED", "APPROVED"])("clears on %s", (state) =>
    expect(
      standingChangeRequests([
        review("CHANGES_REQUESTED", "2026-01-01"),
        review(state, "2026-01-02"),
      ]),
    ).toEqual([]),
  );
});

describe("changeRequestSuperseded", () => {
  it("selects a row whose head moved", () =>
    expect(changeRequestSuperseded({ ...row(), live: { headRefOid: NEW } })).toBe(true));
  it("skips a row on the same head", () =>
    expect(changeRequestSuperseded({ ...row(), live: { headRefOid: OLD } })).toBe(false));
});

import { matchingChangeRequest } from "./core.ts";
it("only recognizes the viewer's exact duplicate and preserves other blockers after reload", () => {
  const cr = row().change_request;
  expect(matchingChangeRequest(live([mine]), cr, new Set(["me"]))).toEqual(mine);
  expect(matchingChangeRequest(live([mine]), cr, new Set(["peer"]))).toBeUndefined();
  for (const change of [{ login: "peer" }, { id: "other" }, { body_sha256: "other" }, { submitted_at: "2026-12-17" }, { commit: NEW }]) {
    const snapshot = JSON.parse(JSON.stringify(live([{ ...mine, ...change }])));
    expect(changeRequestActive(row(), snapshot)).toBe(true);
    expect(matchingChangeRequest(snapshot, cr)).toBeUndefined();
  }
  expect(changeRequestActive({ change_request: { ...cr, review_node_id: undefined } }, live([mine]))).toBe(true);
});

import { bindLegacyReviews } from "./core.ts";
import { authorTurn } from "../queue.ts";
import { settledReview } from "../task-reviews.ts";
it("rechecks an old-head request before and after the first full sync without clearing a peer", () => {
  const selves = new Set(["me"]), url = "https://github.com/o/r/pull/1";
  const legacy = { ...row(), url, change_request: { ...row().change_request, standing_login: undefined, review_node_id: undefined,
    base_sha: NEW, review_id: 17, review_url: url + "#pullrequestreview-17" } };
  const review = { id: mine.id, author: { login: "Me" }, commit: { oid: OLD }, state: "CHANGES_REQUESTED", submittedAt: mine.submitted_at };
  const cached = { ...live([{ login: "Me", commit: OLD }], OLD), url, state: "OPEN", baseRefOid: NEW, reviews: [review], latestReviews: [review] };
  expect(authorTurn({ ...legacy, live: cached }, selves)).toBe(true);
  for (const login of ["me", "peer"]) {
    const pushed = { ...cached, headRefOid: NEW, changeRequestReviews: [{ login, commit: OLD }] };
    expect(changeRequestActive(legacy, pushed, undefined, [], selves)).toBe(login === "peer");
    expect(authorTurn({ ...legacy, live: pushed }, selves)).toBe(false);
  }
  for (const extra of [{}, { submitted_at: "2026-12-16T07:00:00Z", databaseId: 17 }]) {
    const r = JSON.parse(JSON.stringify({ ...legacy, live: { ...cached, changeRequestReviews: [{ ...mine, ...extra }] } }));
    bindLegacyReviews(r, r.live, selves);
    expect(r.change_request.review_node_id).toBe(mine.id);
    expect(settledReview(JSON.parse(JSON.stringify(r)))).toBe("changes_requested");
    expect(authorTurn(r, selves)).toBe(true);
  }
  for (const delta of [{ login: "peer" }, { databaseId: 18 }, { body_sha256: "different" }, { submitted_at: "2025-01-01" }]) {
    bindLegacyReviews(legacy, live([{ ...mine, ...delta }]), selves);
    expect(legacy.change_request.review_node_id).toBeUndefined();
  }
});
