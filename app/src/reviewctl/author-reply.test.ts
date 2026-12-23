import { describe, expect, it } from "bun:test";
import { authorTurn } from "../queue.ts";
import { applyLive, authorRepliedAt, repeatsChangeRequest } from "./core.ts";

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

it("hands a second change request on, except for failed CI", () => {
  expect(repeatsChangeRequest(row(), ["review evidence requests changes"])).toBe(true);
  expect(repeatsChangeRequest(row(), ["failed checks: build"])).toBe(false);
  expect(repeatsChangeRequest({}, ["review evidence requests changes"])).toBe(false);
});
