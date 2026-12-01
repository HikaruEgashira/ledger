import { describe, expect, it } from "bun:test";
import { applyLive } from "./core.ts";

const URL = "https://github.com/example-org/x/pull/1";
const A = "a".repeat(40);
const B = "b".repeat(40);
const SHA = "f".repeat(64);
const APPROVED_AT = "2026-11-29T16:24:11Z";
const live = (updatedAt: string) => ({ url: URL, baseRefOid: A, headRefOid: B, state: "OPEN", isDraft: false, checks: [], updatedAt });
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
    verification: "post-approval-threads-and-live-state",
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
