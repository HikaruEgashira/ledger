import { summarize } from "../operational-snapshot.ts";
import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluate, lazyOnlyChange, pendingCiOnlyChange } from "./core.ts";

const URL = "https://github.com/example-org/x/pull/1";
const A = "a".repeat(40);
const B = "b".repeat(40);
const T = "2026-11-27T00:00:00Z";

function setup(live: Record<string, unknown>) {
  const root = mkdtempSync(join(tmpdir(), "lazy-"));
  const artifact = {
    schema_version: 1, url: URL, base_sha: A, head_sha: B, reviewed_at: T, verdict: "approve",
    coverage: { diff: "pass", security: "pass", tests: "not_applicable", tests_not_applicable_reason: "config" },
    review_threads: { method: "gh", unresolved: 0, verified_at: T, pr_updated_at: T },
    findings: [], escalation: { required: false },
    delivery: { release: { mode: "not_applicable", reason: "none" }, monitoring: { window_minutes: 30, signals: [] }, recovery: { preferred_strategy: "not_applicable" } },
  };
  const body = JSON.stringify(artifact);
  writeFileSync(join(root, "a.json"), body);
  const row = {
    url: URL, evidence_path: "a.json", evidence_sha256: createHash("sha256").update(body).digest("hex"),
    live: { state: "OPEN", isDraft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", checks: [], baseRefOid: A, headRefOid: B, updatedAt: T, ...live },
  };
  return { row, root };
}

describe("evaluate with lazily computed mergeability", () => {
  it("waits instead of re-reviewing when only UNKNOWN blocks", () => {
    const { row, root } = setup({ mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN" });
    expect(evaluate(row, { root, now: Date.parse(T) * 1000 })[0]).toBe("wait_ci");
  });
  it("still re-reviews on conflicts", () => {
    const { row, root } = setup({ mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" });
    expect(evaluate(row, { root, now: Date.parse(T) * 1000 })[0]).toBe("review");
  });
  it("keeps a thread check as fresh as the review evidence", () => {
    const { row, root } = setup({});
    const at = (min: number) => evaluate(row, { root, now: (Date.parse(T) + min * 60_000) * 1000 })[0];
    expect(at(3)).toBe("approve");
    expect(at(6)).not.toBe("approve");
  });
  it("approves when clean", () => {
    const { row, root } = setup({});
    const approvalGate = {};
    expect(evaluate(row, { root, now: Date.parse(T) * 1000, approvalGate })[0]).toBe("approve");
    expect(approvalGate).toMatchObject({ evidence_path: row.evidence_path, failed: 0, pending: 0, blocking_findings: 0, unresolved_threads: 0, evidence_sha256: row.evidence_sha256 });
  });
});

describe("evaluate with an UNSTABLE merge state", () => {
  const gatedRed = { name: "example-approval-check", state: "failure", since: T };
  const run = (checks: object[], mergeStateStatus = "UNSTABLE") => {
    const { row, root } = setup({ mergeStateStatus, checks });
    const gate: Record<string, unknown> = {};
    const [action, reasons] = evaluate(row, { root, now: Date.parse(T) * 1000, gated: ["example-approval-check"], approvalGate: gate });
    const approval = { gate, approved_at: T, base_sha: A, head_sha: B, write_outcome: "confirmed" };
    return { action, reasons, audit: () => summarize([{ ...row, approval }], null, null, { root })["APPROVAL-EVIDENCE"].gates_revalidated };
  };
  it("approves when only an approval-gated check is red, and the audit agrees", () => {
    const r = run([gatedRed, { name: "build", state: "success", since: T }]);
    expect(r.action).toBe("approve");
    expect(r.audit()).toBe(true);
  });
  it("holds when another check is red or pending", () => {
    expect(run([gatedRed, { name: "build", state: "failure", since: T }]).reasons).toContain("pull request merge state is UNSTABLE");
    expect(run([gatedRed, { name: "build", state: "pending", since: T }]).action).not.toBe("approve");
  });
  it("holds when no observed check explains it, or the state is another one", () => {
    expect(run([{ name: "build", state: "success", since: T }]).action).toBe("review");
    expect(run([]).action).toBe("review");
    expect(run([gatedRed], "DIRTY").action).toBe("review");
  });
});

it("binds gate to artifact bytes, refs, observed checks and approval chronology", () => {
  const checks = [{ name: "build", state: "success", since: T }];
  const { row, root } = setup({ checks });
  const gate: Record<string, unknown> = {};
  expect(evaluate(row, { root, now: Date.parse(T) * 1000, approvalGate: gate })[0]).toBe("approve");
  expect(gate).toMatchObject({ checks_observed: 1, observed_checks: checks });
  const approval = { gate, approved_at: T, base_sha: A, head_sha: B, write_outcome: "confirmed" };
  const check = () => summarize([{ ...row, approval }], null, null, { root })["APPROVAL-EVIDENCE"];
  expect(check()).toMatchObject({ gates_revalidated: true, required_ci_verified: null });
  row.evidence_path = "subsequent-review.json";
  row.evidence_sha256 = "f".repeat(64);
  expect(check().gates_revalidated).toBe(true);
  const frozen = gate.evidence_path;
  delete gate.evidence_path;
  expect(check().gates_revalidated).toBeNull();
  gate.evidence_path = frozen;
  gate.checks_observed = 0;
  expect(check().gates_revalidated).toBe(false);
  gate.observed_checks = [];
  expect(check().gates_revalidated).toBeNull();
  gate.checks_observed = 1;
  gate.observed_checks = checks;
  approval.approved_at = "2026-01-01T00:00:00Z";
  expect(check().gates_revalidated).toBe(false);
  approval.approved_at = T;
  writeFileSync(join(root, "a.json"), "{}");
  expect(check().gates_revalidated).toBe(false);
});

it("retains contradictions even among missing gates and absent artifacts", () => {
  const legacy = { approval: { approved_at: T } };
  const mixed = (gate: object) => summarize([legacy, { approval: { approved_at: T, gate } }], null, null)["APPROVAL-EVIDENCE"];
  expect(mixed({ checks_observed: 0 }).gates_revalidated).toBeNull();
  for (const gate of [{ failed: 1 }, { pending: 1 }, { change_requested: true }, { evaluated_at: "2026-11-28T00:00:00Z" }])
    expect(mixed(gate).gates_revalidated).toBe(false);
});

describe("lazyOnlyChange", () => {
  const unknown = ["pull request mergeability is UNKNOWN", "pull request merge state is UNKNOWN"];
  it("refuses a change request grounded only in UNKNOWN mergeability", () => {
    const { row, root } = setup({ mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN" });
    expect(lazyOnlyChange(row, unknown, root)).toBe(true);
  });
  it("keeps a change request with a computed merge block", () => {
    const { row, root } = setup({ mergeable: "CONFLICTING" });
    expect(lazyOnlyChange(row, ["pull request mergeability is CONFLICTING"], root)).toBe(false);
  });
  it("keeps a change request backed by an open blocking finding", () => {
    const { row, root } = setup({ mergeable: "UNKNOWN" });
    const artifact = JSON.parse(readFileSync(join(root, "a.json"), "utf8"));
    const body = JSON.stringify({ ...artifact, verdict: "changes_requested", findings: [{ status: "open", severity: "High", summary: "x" }] });
    writeFileSync(join(root, "a.json"), body);
    row.evidence_sha256 = createHash("sha256").update(body).digest("hex");
    expect(lazyOnlyChange(row, unknown.slice(0, 1), root)).toBe(false);
  });
  it("ignores an empty reason list", () => {
    const { row, root } = setup({});
    expect(lazyOnlyChange(row, [], root)).toBe(false);
  });
});

describe("pendingCiOnlyChange", () => {
  const withFinding = (live: Record<string, unknown>, finding: Record<string, unknown>) => {
    const { row, root } = setup(live);
    const artifact = JSON.parse(readFileSync(join(root, "a.json"), "utf8"));
    const body = JSON.stringify({ ...artifact, verdict: "changes_requested", findings: [{ status: "open", severity: "medium", ...finding }] });
    writeFileSync(join(root, "a.json"), body);
    row.evidence_sha256 = createHash("sha256").update(body).digest("hex");
    return { row, root };
  };
  const reasons = ["review evidence requests changes"];
  it("refuses a change request whose only finding is a pending check", () => {
    const { row, root } = withFinding({ checks: [{ name: "gate", state: "pending" }] }, { summary: "required check gate is pending", location: "GitHub Actions check: gate" });
    expect(pendingCiOnlyChange(row, reasons, root)).toBe(true);
  });
  it("keeps it once the named check has failed", () => {
    const { row, root } = withFinding({ checks: [{ name: "gate", state: "failure" }] }, { summary: "required check gate failed", location: "GitHub Actions check: gate" });
    expect(pendingCiOnlyChange(row, ["failed checks: gate"], root)).toBe(false);
  });
  it("keeps it when another finding is about the code", () => {
    const { row, root } = withFinding({ checks: [{ name: "gate", state: "pending" }] }, { summary: "nil dereference", location: "src/a.go:10" });
    expect(pendingCiOnlyChange(row, reasons, root)).toBe(false);
  });
});

describe("change request support", () => {
  it("rejects a changes_requested verdict once no live blocker or finding remains", async () => {
    const { unsupportedChangeRequest } = await import("./core.ts");
    const { row, root } = setup({});
    expect(unsupportedChangeRequest(row, ["review evidence requests changes"], root)).toBe(true);
    expect(unsupportedChangeRequest(row, ["failed checks: lint"], root)).toBe(false);
  });
});
