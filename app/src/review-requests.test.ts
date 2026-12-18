import { describe, expect, it } from "bun:test";
import { dismissedReview, verdictSince } from "./review-requests.ts";

describe("verdictSince", () => {
  const seen = "2026-12-18T07:41:11Z";
  it("keeps a still-listed request as the same event when my last verdict predates the sighting", () => {
    expect(verdictSince({ change_request: { submitted_at: "2026-12-18T00:31:35Z" } }, seen)).toBe(false);
    expect(verdictSince({}, seen)).toBe(false);
  });
  it("treats a request listed after a newer verdict of mine as a re-request", () => {
    expect(verdictSince({ change_request: { submitted_at: "2026-12-18T07:50:00Z" } }, seen)).toBe(true);
    expect(verdictSince({ approval: { approved_at: "2026-12-18T07:50:00Z" } }, seen)).toBe(true);
  });
  it("refreshes when the previous sighting time is unknown", () => {
    expect(verdictSince({}, undefined)).toBe(true);
  });
});

const sha = "a".repeat(40);
const pr = (reviews: object[], hasNextPage = false) => ({
  url: "https://github.com/example-org/repo/pull/1",
  number: 1,
  state: "OPEN",
  baseRefOid: sha,
  headRefOid: sha,
  updatedAt: "2026-10-23T00:00:00Z",
  repository: { nameWithOwner: "example-org/repo" },
  latestReviews: { nodes: reviews, pageInfo: { hasNextPage } },
});

describe("dismissedReview", () => {
  it("matches when the login's latest review is dismissed", () => {
    const got = dismissedReview(pr([{ author: { login: "Me" }, state: "DISMISSED" }]), "me");
    expect(got?.url).toBe("https://github.com/example-org/repo/pull/1");
  });

  it("ignores other states and other reviewers", () => {
    expect(dismissedReview(pr([{ author: { login: "me" }, state: "APPROVED" }]), "me")).toBeNull();
    expect(dismissedReview(pr([{ author: { login: "x" }, state: "DISMISSED" }]), "me")).toBeNull();
  });

  it("rejects incomplete latestReviews", () => {
    expect(() => dismissedReview(pr([], true), "me")).toThrow(/latestReviews is incomplete/);
  });
});
