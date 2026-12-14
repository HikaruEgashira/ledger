import { expect, test } from "bun:test";
import { approvalGated, blockingChecks } from "../../packages/core/src/review-gate.ts";

test("validate-review and kin never count as failed CI", () => {
  for (const n of ["validate-review", "validate-review / validate-review", "Validate-PR-Review", "check-approval", "require-approval"]) expect(approvalGated(n)).toBe(true);
  expect(approvalGated("build")).toBe(false);
  expect(approvalGated("prevalidate-review-x")).toBe(false);
  const r = blockingChecks([{ name: "validate-review", state: "failure" }, { name: "build", state: "failure" }], 0);
  expect(r.failed).toEqual(["build"]);
});
