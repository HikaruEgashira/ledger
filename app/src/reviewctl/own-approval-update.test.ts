import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyLive, newRow, readLedger, ROOT, writeLedger } from "./core.ts";
import { commandRecord } from "./commands.ts";
import { mergeCandidate, mergeRows } from "./merge.ts";
import { plan, targets } from "../queue.ts";

const URL = "https://github.com/example-org/x/pull/1";
const A = "a".repeat(40);
const B = "b".repeat(40);
const SHA = "f".repeat(64);
const APPROVED_AT = "2026-11-29T16:24:11Z";
const live = (updatedAt: string) => ({ url: URL, baseRefOid: A, headRefOid: B, latestReviews: [{ id: "PRR_mine", author: { login: "me" }, state: "APPROVED", commit: { oid: B } }], state: "OPEN", isDraft: false, checks: [], updatedAt });
// GitHub served the pre-approval updatedAt during post-approval verification.
const row = (): Record<string, any> => ({
  url: URL,
  status: "approved",
  decision: { action: "approved", reasons: [], at: APPROVED_AT },
  evidence_path: "review-artifacts/records/x.json",
  evidence_sha256: SHA,
  approval: {
    head_sha: B,
    base_sha: A,
    approved_at: APPROVED_AT,
    standing_login: "me", review_id: "PRR_mine", verification: "post-approval-threads-and-live-state",
    verified_evidence_sha256: SHA,
  },
  live: live("2026-11-28T08:02:12Z"),
});

describe("applyLive after this ledger's own approval", () => {
  it("keeps the verdict when updatedAt catches up to the approval itself", () => {
    const r = row();
    expect(applyLive(r, live(APPROVED_AT))).toEqual([]);
    expect(r.status).toBe("approved");
    expect(r.evidence_sha256).toBe(SHA);
  });
  it("keeps the verdict when GitHub stamps the approval's bump a second after submitted_at", () => {
    const r = row();
    expect(applyLive(r, live("2026-11-29T16:24:12Z"))).toEqual([]);
    expect(r.status).toBe("approved");
    expect(r.evidence_sha256).toBe(SHA);
  });
  it("still invalidates on activity after the approval", () => {
    const r = row();
    expect(applyLive(r, live("2026-11-29T16:24:17Z")).map((e) => e.event)).toEqual(["PR_UPDATED"]);
    expect(r.status).toBe("queued");
    expect(r.evidence_path).toBeNull();
  });
  it("still invalidates when the approval was never verified", () => {
    const r = row();
    r.status = "approval_pending_verification";
    r.approval.verification = "pending";
    expect(applyLive(r, live(APPROVED_AT)).map((e) => e.event)).toEqual(["PR_UPDATED"]);
  });
  it("keeps the verdict and evidence when the merge itself bumps updatedAt", () => {
    const r = row();
    const merged = { ...live("2026-11-29T17:00:00Z"), state: "MERGED", mergedAt: "2026-11-29T17:00:00Z", mergeCommit: { oid: "c".repeat(40) } };
    expect(applyLive(r, merged).map((e) => e.event)).toEqual(["MERGED"]);
    expect(r.evidence_sha256).toBe(SHA);
    expect(r.decision?.action).toBe("approved");
  });
});

it("reads new comments even in the approval timestamp window", () => {
  const r = row();
  const t = "2026-11-29T16:24:12Z";
  r.live = live(t); // multiple events can share one GitHub timestamp
  applyLive(r, { ...live(t), lastDiscussionAt: t });
  expect(r.status).toBe("queued");
  expect(mergeCandidate(r, r.live)).not.toBeNull();
});

it("rechecks an unrequested local approval and only lands after a fresh successful record", () => {
  const dir = mkdtempSync(join(ROOT, ".test-recheck-"));
  try {
    const ledger = join(dir, "pull_requests"), artifact = join(dir, "review.json");
    const r = { ...newRow(URL, 50), ...row(), relevance: { verdict: "relevant" } };
    const t = new Date(Date.now() - 10_000).toISOString();
    const next = { ...live(t), mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", changedFiles: 1,
      latestReviews: [{ id: "PRR_mine", author: { login: "me" }, state: "APPROVED", commit: { oid: B } }] };
    const wanted = (x: Record<string, any>) => targets([x], () => false, new Set(["me"]));
    expect(mergeCandidate(r, next)).not.toBeNull();
    applyLive(r, next);
    expect(mergeCandidate(r, next)).not.toBeNull();
    const target = wanted(r)[0]!;
    expect(target.url).toBe(URL);
    expect(target.requested).toBeUndefined();
    const prior = { ...target, trigger: undefined, updated: APPROVED_AT + "|", attempts: 1,
      state: "running" as const, enqueued_at: APPROVED_AT, exit_code: 0 };
    expect(plan({ [URL]: prior }, [target], Date.now(), () => false).start).toHaveLength(1);
    writeLedger(ledger, [r]);
    const record = (updatedAt: string, blocker = false) => {
      const at = new Date().toISOString();
      writeFileSync(artifact, JSON.stringify({
        schema_version: 1, url: URL, base_sha: A, head_sha: B, reviewed_at: at, verdict: "approve",
        coverage: { diff: "pass", security: "pass", tests: "not_applicable", tests_not_applicable_reason: "config" },
        review_threads: { method: "gh", unresolved: 0, verified_at: at, pr_updated_at: updatedAt },
        findings: blocker ? [{ severity: "high", status: "open", summary: "new objection" }] : [],
        escalation: { required: false },
        delivery: { release: { mode: "not_applicable", reason: "none" }, monitoring: { window_minutes: 30, signals: [] }, recovery: { preferred_strategy: "not_applicable" } },
      }));
      commandRecord({ ledger, artifact, url: URL });
      return readLedger(ledger)[0]!;
    };
    expect(() => record(APPROVED_AT)).toThrow("reread");
    const blocked = record(t, true);
    expect(mergeCandidate(blocked, next)).not.toBeNull();
    const ready = record(t);
    expect(ready.status).toBe("approved");
    expect(ready.approval.approved_at).toBe(APPROVED_AT);
    expect(ready.approval.verified_evidence_sha256).toBe(ready.evidence_sha256);
    expect(wanted(ready)).toEqual([]);
    expect(mergeCandidate(ready, { ...next, reviewDecision: "CHANGES_REQUESTED" })).not.toBeNull();
    const landed: string[] = [];
    mergeRows([ready], () => ({ live: next, defaultMethod: "SQUASH" }), (url) => { landed.push(url); });
    expect(landed).toEqual([URL]);
    const objection = { ...next, reviewDecision: "CHANGES_REQUESTED", latestReviews: [...next.latestReviews,
      { author: { login: "peer" }, state: "CHANGES_REQUESTED", commit: { oid: B } }] };
    applyLive(ready, objection);
    expect(wanted(ready)).toHaveLength(1);
    expect(mergeCandidate(ready, objection)).not.toBeNull();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
