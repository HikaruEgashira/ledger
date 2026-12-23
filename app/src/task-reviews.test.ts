import { expect, test } from "bun:test";
import * as store from "./lib/store.ts";
import { askReviews, ownerTeam, prUrls, reopenOnRequest, reviewVerdict } from "./task-reviews.ts";
import { loadSources } from "./lib/sources.ts";
import { targets } from "./queue.ts";
import { errorTargets } from "./error-triage.ts";
import { applyReply, releaseUnasked, closeBlocker, merge, dropOwnedReviews, foldTaskCards, linkReviews, owedReviews, settleReviews, syncPrompt, validate, type TaskRow } from "./tasks.ts";

const PR = "https://github.com/acme/x/pull/105";
const second = PR + "2";
const live = { latestReviews: [{ id: "PRR_mine", author: { login: "me" }, state: "APPROVED", commit: { oid: "b".repeat(40) } }], state: "OPEN", isDraft: false, headRefOid: "b".repeat(40), baseRefOid: "a".repeat(40), checks: [] };
const refs = { head_sha: live.headRefOid, base_sha: live.baseRefOid };
const approved = { url: PR, status: "approved", live, evidence_sha256: "digest",
  approval: { ...refs, standing_login: "me", review_id: "PRR_mine", verification: "post-approval-threads-and-live-state", verified_evidence_sha256: "digest" } };
const changes = { url: second, status: "changes_requested", live: { ...live, changeRequestReviews: [{ login: "me", id: "CR", body_sha256: "body", submitted_at: "2026-12-01", commit: live.headRefOid }] },
  change_request: { ...refs, standing_login: "me", review_node_id: "CR", body_sha256: "body", submitted_at: "2026-12-01", verification: "confirmed", write_outcome: "confirmed" } };
const row = (o: Partial<TaskRow> = {}): TaskRow => ({ id: "slack:C1:1.2", source: "slack", axis: "review", url: "u", title: "t", counterpart: "c", activity: "1.2", ball: "triage", intake_at: "", synced_at: "", ...o }) as TaskRow;

test("prUrls keeps canonical PR URLs only", () => {
  expect(prUrls([`${PR}/commits`, PR, "https://github.com/acme/x/issues/1", 3])).toEqual([PR]);
  expect(prUrls(undefined)).toEqual([]);
});

test("a request naming a PR waits on the review ledger, linked to it", () => {
  const r = row();
  expect(linkReviews(r, [PR], "2026-12-03T00:00:00Z")).toBe(true);
  expect(r).toMatchObject({ ball: "theirs", reviews: [PR], links: [PR] });
  expect(linkReviews(r, [], "2026-12-03T00:00:00Z")).toBe(false);
});

test("the task comes back once the ledger settles every PR", () => {
  const r = row({ ball: "theirs", reviews: [PR], review_asked_by: "please review" });
  expect(settleReviews([r], [{ url: PR, status: "queued" }], "n")).toEqual([]);
  expect(reviewVerdict([PR], [])).toBeNull();
  expect(settleReviews([r], [approved], "n")).toEqual([r.id]);
  expect(r.ball).toBe("mine");
  expect(r.note).toContain("approved");
});

test("one outstanding PR keeps the task open with or without a quote", () => {
  for (const status of ["candidate", "queued", "reviewing", "waiting_ci", "ready_to_approve", "approval_pending_verification",
    "approved", "changes_requested", "escalation", "error", "dismissed", "unexpected"]) {
    for (const review_asked_by of ["request", undefined]) {
      const r = row({ ball: "theirs", reviews: [PR, second], review_asked_by });
      const before = structuredClone(r);
      expect(settleReviews([r], [approved, { url: second, status, live }], "n")).toEqual([]);
      expect(r).toEqual(before);
    }
  }
  expect(reviewVerdict([], [])).toBeNull();
  expect(reviewVerdict([PR, second], [approved])).toBeNull();
});

test("only current verified receipts or terminal PRs can settle a mixed request", () => {
  for (const status of ["closed", "merged", "merged_waiting_release", "post_release_monitoring", "delivery_abandoned", "completed"]) {
    const r = row({ ball: "theirs", reviews: [PR, second, "third"], review_asked_by: "please review" });
    expect(settleReviews([r], [approved, changes, { url: "third", status }], "n")).toEqual([r.id]);
    expect(r.note).toEndWith(status === "closed" ? "third closed" : "third merged");
  }
  const stale = { ...live, headRefOid: "c".repeat(40) };
  for (const r of [{ ...approved, live: stale }, { ...changes, live: stale },
    { ...approved, evidence_sha256: "changed" }, { ...changes, live: { ...live, isDraft: true } },
    { ...changes, change_request: { ...changes.change_request, verification: "withdrawn" } },
    { ...changes, change_request: { ...changes.change_request, write_outcome: "unknown" } }])
    expect(reviewVerdict([r.url], [r])).toBeNull();
});

test("incomplete intake and CI waits survive source closure, stale timeouts and manual done", () => {
  const r = row({ ball: "theirs", reviews: [PR], review_asks: [second], review_asked_by: "request" });
  expect(settleReviews([r], [approved], "n")).toEqual([]);
  expect(r.ball).toBe("theirs");
  expect(closeBlocker([r], r.id)).toBeTruthy();
  const member = { ...r, owes: { to: "primary", since: "n" } };
  expect(releaseUnasked([member], () => false).rows[0].ball).toBe("theirs");
  expect(() => applyReply(member, "", [], () => true, "n")).toThrow("awaiting review");
  for (const activity of [r.activity, "2.0"]) {
    expect(merge([r], [{ ...r, activity, ball: "done" }], "n").rows[0].ball).toBe("theirs");
  }
});

test("pending checks remain tracked, actionable recommendations resume, and errors go to recovery", () => {
  const asked = { ...changes, ask: { task: "t" }, relevance: { verdict: "relevant" } };
  const waiting = { ...asked, status: "waiting_ci", live: { ...live, checks: [{ name: "build", state: "pending" }] } };
  const jobs = (r: object) => targets([r], () => false, new Set());
  expect(jobs(waiting)).toEqual([]);
  expect(jobs({ ...waiting, live: { ...live, checks: [{ name: "build", state: "failure" }] } })).toHaveLength(1);
  expect(jobs({ ...asked, status: "ready_to_approve" })).toHaveLength(1);
  expect(jobs({ ...asked, change_request: undefined })).toHaveLength(1);
  expect(jobs(asked)).toEqual([]);
  expect(jobs({ ...asked, status: "ready_to_approve", live: { ...live, isDraft: true } })).toEqual([]);
  const failed = { ...asked, status: "error", last_error: "review write rejected" };
  expect(jobs(failed)).toEqual([]);
  expect(errorTargets([failed])[0].members).toEqual([second]);
});

test("mention phase searches only the recent window", () => {
  const { mkdtempSync } = require("node:fs");
  const ledger = `${mkdtempSync(`${process.env.TMPDIR ?? "/tmp"}/tasks-`)}/tasks`;
  const p = syncPrompt(ledger, loadSources().filter((s) => s.name === "slack"), Date.now(), "mention")!;
  const run = JSON.parse(p.slice(p.indexOf("[")));
  expect(Object.keys(run[0]).sort()).toEqual(["connector", "mcp", "recent_from", "source"]);
});

test("validate drops non-PR prs", () => {
  const v = validate({ source: "slack", axis: "review", url: "https://example.slack.com/archives/C00000000/p1700000000000000", activity: "1", ball: "triage", prs: ["nope"] });
  expect(v.prs).toBeUndefined();
});

test("only a worker's hand-off owes an intake, never a PR the thread merely names", () => {
  expect(owedReviews(row({ prs: [PR], ball: "mine" }))).toEqual([]);
  expect(owedReviews(row({ review_asks: [PR] }))).toEqual([PR]);
  expect(owedReviews(row({ review_asks: [PR], for: "x" }))).toEqual([]);
  expect(owedReviews(row({ review_asks: [PR], via: "keyword" }))).toEqual([]);
});

test("new thread activity on a reviewed PR is not a re-request until a worker hands it over again", () => {
  const r = row({ ball: "done", reviews: [PR], prs: [PR], activity: "1.3", reviews_activity: "1.2" });
  expect(owedReviews(r)).toEqual([]);
  r.review_asks = [PR];
  expect(linkReviews(r, [PR], "2026-12-03T00:00:00Z")).toBe(true);
  expect(r).toMatchObject({ ball: "theirs", reviews_activity: "1.3", note: "再レビュー依頼をレビュー台帳へ連携" });
  expect(r.review_asks).toBeUndefined();
  expect(owedReviews(r)).toEqual([]);
});

test("a re-request reopens a changes_requested row in the review ledger", () => {
  const { mkdtempSync, writeFileSync } = require("node:fs");
  const ledger = `${mkdtempSync(`${process.env.TMPDIR ?? "/tmp"}/rr-`)}/pull_requests`;
  const PR = "https://github.com/example-org/x/pull/105";
  store.setRows(ledger, []);
  const view = () => ({ url: PR, state: "OPEN", isDraft: false, checks: [], baseRefOid: "a".repeat(40), headRefOid: "b".repeat(40), updatedAt: "2026-12-03T00:00:00Z" });
  expect(askReviews([PR], "t1", ledger, () => ({ ...view(), isDraft: true })).asked).toEqual([]);
  expect(askReviews([PR], "t1", ledger, view as any).added).toEqual([PR]);
  const { readLedger, writeLedger } = require("./reviewctl/core.ts");
  const rows = readLedger(ledger);
  rows[0].status = "changes_requested";
  writeLedger(ledger, rows);
  askReviews([PR], "t1", ledger, view as any);
  expect(readLedger(ledger)[0].status).toBe("queued");
});

test("a task tied to a PR card folds into it instead of showing twice", () => {
  const pr = { url: PR, action: "review" as string | null };
  const other = row({ id: "slack:C1:9.9", url: "u2" });
  const out = foldTaskCards([pr], [{ id: "slack:C1:1.2" }, { id: other.id }], [row({ reviews: [PR], counterpart: "Usui" }), other]);
  expect(out.map((t) => t.id)).toEqual([other.id]);
  expect(pr.action).toBe("review · slack: Usui");
});

test("a re-request after my verdict reopens the row; merged and closed stay", () => {
  expect(reopenOnRequest("changes_requested")).toBe("queued");
  expect(reopenOnRequest("escalation")).toBe("queued");
  expect(reopenOnRequest("merged")).toBe("merged");
  expect(reopenOnRequest("closed")).toBe("closed");
  expect(reopenOnRequest("queued")).toBe("queued");
});

test("a settled review with no quoted ask to me closes silently", () => {
  const r = row({ ball: "theirs", reviews: [PR] });
  expect(settleReviews([r], [{ url: PR, status: "merged" }], "n")).toEqual([]);
  expect(r.ball).toBe("done");
});

test("a PR already requested from an owner team is not mine", () => {
  expect(ownerTeam({ reviewRequests: [{ slug: "Acme-Team" }] }, new Set(["acme-team"]))).toBe("acme-team");
  expect(ownerTeam({ reviewRequests: [{ login: "someone" }] }, new Set(["acme-team"]))).toBeNull();
  const r = row({ review_asks: [PR] });
  expect(dropOwnedReviews(r, [PR], "n")).toBe(true);
  expect(r).toMatchObject({ ball: "done" });
  expect(r.review_asks).toBeUndefined();
});

test.each(["CLOSED", "MERGED"])("terminal %s drafts settle at intake and on a later read", state => {
  const { mkdtempSync, rmSync } = require("node:fs");
  const dir = mkdtempSync(`${process.env.TMPDIR ?? "/tmp"}/draft-terminal-`);
  try {
    const ledger = dir + "/pull_requests", url = "https://github.com/example-org/x/pull/105";
    const view = () => ({ ...live, url, state, isDraft: true });
    for (let i = 0; i < 2; i++) {
      expect(askReviews([url], "t", ledger, view).asked).toEqual([url]);
      expect(reviewVerdict([url], store.rows(ledger))).toBe(url + " " + state.toLowerCase());
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a skipped last ask clears the pending flag even after a new message, and an empty legacy flag never blocks", () => {
  const r = row({ review_asks: [PR], activity: "1" });
  const current = merge([r], [{ ...r, activity: "2", ball: "mine" }], "n").rows[0]!;
  expect(current.review_pending).toBe(true);
  expect(dropOwnedReviews(current, [PR], "n")).toBe(true);
  expect(current.review_pending).toBeUndefined();
  expect(closeBlocker([current], current.id)).toBeNull();
  expect(closeBlocker([{ ...current, review_pending: true }], current.id)).toBeNull();
  for (const patch of [{ ball: "human" as const }, { involved: false }, { blocked_on: { source: "jira", since: "n" } }])
    expect(owedReviews({ ...r, ...patch })).toEqual([]);
});
