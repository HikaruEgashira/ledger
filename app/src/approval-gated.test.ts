import { expect, test } from "bun:test";
import { approvalGated, blockingChecks } from "../../packages/core/src/review-gate.ts";

test("configured approval-gated checks never count as failed CI; nothing is gated by default", () => {
  const gated = ["gated-check"];
  for (const n of ["gated-check", "wf / gated-check", "Gated-Check"]) expect(approvalGated(n, gated)).toBe(true);
  expect(approvalGated("pre-gated-check", gated)).toBe(false);
  expect(approvalGated("gated-check", [])).toBe(false);
  const checks = [{ name: "gated-check", state: "failure" as const }, { name: "build", state: "failure" as const }];
  expect(blockingChecks(checks, 0, [], undefined, gated).failed).toEqual(["build"]);
  expect(blockingChecks(checks, 0, []).failed).toEqual(["gated-check", "build"]);
});
