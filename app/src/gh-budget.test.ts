import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gate } from "./gh-budget.ts";

test("an agent over its hourly budget waits alone; another agent keeps its share", () => {
  const dir = mkdtempSync(join(tmpdir(), "gh-budget-"));
  const t0 = 1_000_000_000;
  for (let i = 0; i < 3; i++) expect(gate("a", t0 + i, 3, dir).ok).toBe(true);
  const over = gate("a", t0 + 10, 3, dir);
  expect(over.ok).toBe(false);
  if (!over.ok) expect(over.waitMs).toBe(3_600_000 - 10);
  expect(gate("b", t0 + 10, 3, dir).ok).toBe(true);
  // The oldest call ages out of the sliding hour: a is back.
  expect(gate("a", t0 + 3_600_001, 3, dir).ok).toBe(true);
});
