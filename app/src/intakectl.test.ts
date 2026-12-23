import { expect, test } from "bun:test";
import { canonicalUrls, intakeRecord, reopenOwned, requestAgain, main, validateReason } from "./intakectl.ts";
import { nowMicros, timestamp } from "./lib/util.ts";
import { ALL_STATUSES } from "../../packages/core/src/pr.ts";
import { plan, scopeExcluder, targets } from "./queue.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandJudge } from "./reviewctl/commands.ts";
import { readLedger, writeLedger, newRow } from "./reviewctl/core.ts";

const URL = "https://github.com/example-org/example/pull/1";
const live = { url: URL, state: "OPEN", isDraft: false, baseRefOid: "a".repeat(40), headRefOid: "b".repeat(40), checks: [] };
const user = (changes = {}) => intakeRecord(URL, 50, "requested by URL", { ...live, ...changes }, nowMicros(), "user");

test("a user URL records a required direct request and goes through judgment", () => {
  expect(newRow(URL, 50).status).toBe("candidate");
  const row = user();
  expect(row.intake).toMatchObject({ mode: "trusted-exact-url", source: "user", reason: "requested by URL" });
  expect(row.intake.scope).toBeUndefined();
  expect(row.approval).toBeNull();
  expect(targets([row], () => true, new Set())[0]).toMatchObject({ url: URL, kind: "judge", scope: "direct", requested: true });
  const polled = intakeRecord(URL, 50, "poll", live, nowMicros(), "review-poller", "team");
  expect(polled.review_requests).toBeUndefined();
  expect(polled.intake.scope).toBe("team");
});

test("an owned reopen invalidates stale evidence without creating a direct request", () => {
  const row = intakeRecord(URL, 50, "poll", live, nowMicros(), "review-poller", "team");
  const closed = { ...live, state: "CLOSED" };
  Object.assign(row, { live: closed, status: "closed", evidence_sha256: "obsolete", relevance: { verdict: "relevant", reason: "owned review scope team" } });
  expect(reopenOwned(row, "team", nowMicros(), () => closed)).toBe(false);
  expect(reopenOwned(row, "team", nowMicros(), () => live)).toBe(true);
  expect(row).toMatchObject({ status: "queued", live, evidence_sha256: null });
  expect(row.review_requests).toBeUndefined();
  expect(targets([row], scopeExcluder([{ name: "team", owned: true }]), new Set())[0]).toMatchObject({ url: URL, scope: "team", requested: true });
  expect(reopenOwned(row, "team", nowMicros(), () => live)).toBe(false);
});

test("exact user intake holds drafts and rejects closed or mismatched PRs", () => {
  expect(targets([user({ isDraft: true })])).toEqual([]);
  for (const change of [{ isDraft: undefined }, { state: "CLOSED" }, { state: "MERGED" }, { url: URL + "2" }])
    expect(() => user(change)).toThrow();
});

test("only exact in-org URLs are eligible and duplicate inputs collapse", () => {
  expect(canonicalUrls([URL, URL + "/"])).toEqual([URL]);
  for (const value of [URL.replace("example-org", "other"), URL + "?q=foo", URL.replace("example/", "*/"), "https://github.com/search"])
    expect(() => canonicalUrls([value])).toThrow();
  expect(() => validateReason("  ")).toThrow();
});

test("intake requires an explicit source and only pollers supply scope", () => {
  for (const args of [[], ["--source", "slack", "--scope", "x"], ["--source", "review-poller"], ["--source", "user", "--scope", "x"]])
    expect(main(["add", URL, "--reason", "manual", ...args])).not.toBe(0);
});

test("a newer exact request reopens a dismissal and invalidates prior evidence", () => {
  const now = nowMicros();
  const row = intakeRecord(URL, 8, "poll", live, now - 10, "review-poller", "team");
  const intake = row.intake;
  const relevance = { verdict: "dismissed", at: timestamp(now - 2) };
  Object.assign(row, { status: "dismissed", relevance, evidence_sha256: "kept", review_requests: [{ source: "task", from: "t" }] });
  const changed = { ...live, headRefOid: "c".repeat(40) };
  expect(requestAgain(row, "please review", now, now - 2, () => live)).toBe(false);
  for (const bad of [{ isDraft: undefined }, { url: URL.replace("example-org", "other") }])
    expect(() => requestAgain(row, "please review", now, now - 1, () => ({ ...live, ...bad }))).toThrow();
  expect(row.status).toBe("dismissed");
  expect(requestAgain(row, "please review", now, now - 1, () => changed)).toBe(true);
  expect(row).toMatchObject({ status: "candidate", priority: 8, intake, relevance, evidence_sha256: null });
  expect(row.review_requests).toEqual([{ source: "task", from: "t" },
    { source: "user", from: null, scope: "direct", strength: "required", active: true, reason: "please review", at: timestamp(now - 1) }]);
  expect(targets([row], () => true, new Set())[0]).toMatchObject({ kind: "judge", requested: true, head: changed.headRefOid });
  expect(requestAgain(row, "please review", now, null, () => live)).toBe(false);
  row.status = "dismissed";
  expect(requestAgain(row, "please review", now, now - 1, () => live)).toBe(false);
  expect(requestAgain(row, "please review", now, now, () => live)).toBe(true);
  expect(row.review_requests).toHaveLength(2);
});

test("a poller judge in flight cannot dismiss a later direct request", () => {
  const dir = mkdtempSync(join(tmpdir(), "user-intake-"));
  try {
    const ledger = join(dir, "pull_requests");
    const row = intakeRecord(URL, 8, "poll", live, nowMicros(), "review-poller", "team");
    expect(requestAgain(row, "review", nowMicros(), null, () => live)).toBe(true);
    writeLedger(ledger, [row]);
    expect(() => commandJudge({ ledger, url: URL, verdict: "dismissed", reason: "peer" })).toThrow(/user requested/);
    const saved = readLedger(ledger);
    expect(saved[0]!.status).toBe(row.status);
    expect(targets(saved, () => true, new Set())[0]).toMatchObject({ kind: "judge", requested: true });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test.each([...ALL_STATUSES])("explicit user URL on %s", (status) => {
  const now = nowMicros();
  const peer = { ...live, latestReviews: [{ state: "COMMENTED", author: { login: "peer" } }] };
  const row = intakeRecord(URL, 8, "poll", peer, now - 10, "review-poller", "team");
  const relevance = { verdict: status === "dismissed" ? "dismissed" : "relevant", at: timestamp(now - 5) };
  Object.assign(row, { status, relevance, evidence_sha256: "original" });
  const before = structuredClone(row);
  const eligible = ["approved", "closed", "candidate", "dismissed", "queued", "reviewing", "waiting_ci", "changes_requested", "ready_to_approve", "escalation", "approval_pending_verification", "error"];
  if (!eligible.includes(status)) {
    expect(requestAgain(row, "ask", now, now, () => { throw Error("unexpected fetch"); })).toBe(false);
    expect(row).toEqual(before);
    return;
  }
  for (const bad of [{ isDraft: undefined }, { url: URL.replace("example-org", "other") }]) {
    expect(() => requestAgain(row, "ask", now, now, () => ({ ...peer, ...bad }))).toThrow();
    expect(row).toEqual(before);
  }
  expect(targets([row], () => true, new Set())).toEqual([]);
  expect(requestAgain(row, "ask", now, now, () => peer)).toBe(true);
  expect(row).toMatchObject({ intake: before.intake, priority: 8, relevance, evidence_sha256: null, approval: null });
  expect(requestAgain(row, "repeat", now, now, () => peer)).toBe(false);
  expect(requestAgain(row, "old", now, now - 1, () => peer)).toBe(false);
  expect(row.review_requests).toHaveLength(1);
  if (status === "approval_pending_verification") {
    expect(row.status).toBe(status);
    return;
  }
  const [target] = targets([row], () => true, new Set());
  expect(target).toMatchObject({ requested: true, scope: "team" });
  expect(target?.kind ?? "review").toBe(["candidate", "dismissed"].includes(status) ? "judge" : "review");
  const spent = { ...target!, trigger: undefined, state: "exhausted" as const, attempts: 3, enqueued_at: timestamp(now) };
  const next = plan({ [URL]: spent }, [target!], Date.now(), () => false);
  expect(next.start).toHaveLength(1);
  expect(plan({ [URL]: { ...spent, trigger: target!.trigger } }, [target!], Date.now(), () => false).start).toHaveLength(0);
});

import { applyLive, requireCurrentEvidence } from "./reviewctl/core.ts";
import { settledReview } from "./task-reviews.ts";
import { verifiedStage } from "./reviewctl/deployments.ts";
import { PRE_MERGE } from "../../packages/core/src/pr.ts";

const states = ["candidate", "dismissed", "closed", ...PRE_MERGE];
const cases = {
  same: {}, pushed: { headRefOid: "c".repeat(40) }, rebased: { baseRefOid: "d".repeat(40) },
  reopened: {}, draft: { isDraft: true },
};
for (const [scenario, change] of Object.entries(cases)) {
  test.each(states)(scenario + " request on %s survives sync and the previous worker's exit", (status) => {
    const now = nowMicros();
    const row = newRow(URL, 50);
    const refs = { base_sha: live.baseRefOid, head_sha: live.headRefOid };
    const approval = { ...refs, verification: status === "approval_pending_verification" ? "pending" : "post-approval-threads-and-live-state",
      verified_evidence_sha256: "old", review_id: 1 };
    Object.assign(row, {
      status, live: { ...live, state: status === "closed" || scenario === "reopened" ? "CLOSED" : "OPEN" },
      relevance: { verdict: status === "dismissed" ? "dismissed" : status === "candidate" ? undefined : "relevant", at: timestamp(now - 5) },
      approval, decision: { ...refs, action: "wait_ci", evidence_sha256: "old" }, evidence_sha256: "old", evidence_path: "old.json",
      change_request: { ...refs, verification: "confirmed", write_outcome: "confirmed" },
    });
    const fresh = { ...live, ...change, latestReviews: [{ author: { login: "me" }, state: "APPROVED", commit: { oid: live.headRefOid } }] };
    const jobs = () => targets([row], () => true, new Set(["me"]));
    const assertPending = () => {
      expect(row.request_generation).toBe(1);
      expect(row.review_requests[0].at).toBe(timestamp(now));
      expect(row.approval.review_id).toBe(1);
      expect(row.evidence_sha256).toBeNull();
      expect(row.evidence_path).toBeNull();
      expect(row.decision?.action).not.toBe("wait_ci");
      expect(settledReview(row)).toBeNull();
      expect(verifiedStage(row, fresh)).toBeNull();
      expect(jobs()).toHaveLength(row.live.isDraft ? 0 : 1);
    };
    expect(requestAgain(row, "review", now, now, () => fresh)).toBe(true);
    assertPending();
    applyLive(row, fresh);
    assertPending();
    expect(() => requireCurrentEvidence(row, {})).toThrow(/request changed/);
    expect(() => requireCurrentEvidence(row, { request_generation: 1 })).not.toThrow();
    const old = { url: URL, head: live.headRefOid, updated: "", state: "running" as const, attempts: 1,
      scope: "direct", priority: 50, enqueued_at: timestamp(now - 10), exit_code: 0, trigger: "old" };
    const next = plan({ [URL]: old }, jobs(), Date.now(), () => false);
    expect(next.start).toHaveLength(fresh.isDraft ? 0 : 1);
    assertPending();
    if (fresh.isDraft) {
      applyLive(row, { ...fresh, isDraft: false });
      assertPending();
    }
    expect(requestAgain(row, "retry", now, now, () => fresh)).toBe(false);
    expect(row.request_generation).toBe(1);
    expect(settledReview({ ...row, status: "changes_requested" })).toBeNull();
  });
}

test("closed and merged PRs stay terminal, including draft snapshots", () => {
  for (const state of ["CLOSED", "MERGED"]) {
    const row = { ...newRow(URL, 50), status: "closed" };
    const before = structuredClone(row);
    expect(requestAgain(row, "review", nowMicros(), null, () => ({ ...live, state, isDraft: true }))).toBe(false);
    expect(row).toEqual(before);
  }
});

test("a legacy decision or a different generation, digest or ref cannot open a deployment gate", () => {
  const decision = { action: "wait_ci", base_sha: live.baseRefOid, head_sha: live.headRefOid, evidence_sha256: "digest" };
  const row = { status: "waiting_ci", live, evidence_sha256: "digest", decision };
  expect(verifiedStage(row, live)).toBe("reviewed");
  expect(verifiedStage({ ...row, request_generation: 1 }, live)).toBeNull();
  for (const d of [{ action: "wait_ci" }, { ...decision, head_sha: "other" }, { ...decision, base_sha: "other" }, { ...decision, evidence_sha256: "old" }])
    expect(verifiedStage({ ...row, decision: d }, live)).toBeNull();
});

test("only a judge worker records a scope that can later be superseded", () => {
  const ledger = join(mkdtempSync(join(tmpdir(), "dismissal-")), "pull_requests");
  const row = intakeRecord(URL, 50, "poll", live, nowMicros(), "review-poller", "team");
  for (const automatic of [false, true]) {
    writeLedger(ledger, [row]);
    const env = { ...process.env, LEDGER_JOB: "1", QUEUE_URL: URL, QUEUE_JUDGE_SCOPE: automatic ? "team" : undefined, QUEUE_JUDGE_ALL: "false" };
    const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "reviewctl/cli.ts"), "--ledger", ledger,
      "judge", URL, "--verdict", "dismissed", "--reason", "peer review"], { env });
    expect(result.exitCode).toBe(0);
    expect(readLedger(ledger)[0].relevance.judge_scope).toBe(automatic ? "team" : null);
    expect(readLedger(ledger)[0].relevance.judge_all).toBe(automatic ? false : undefined);
  }
});
