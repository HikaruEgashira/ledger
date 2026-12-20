import { describe, expect, it } from "bun:test";
import { resolve } from "node:path";
import { codeMoved, headOf } from "./code-version.ts";

describe("codeMoved", () => {
  it("restarts only when both commits are known and differ", () => {
    expect(codeMoved("a", "b")).toBe(true);
    expect(codeMoved("a", "a")).toBe(false);
    expect(codeMoved(null, "b")).toBe(false);
    expect(codeMoved("a", null)).toBe(false);
  });
  it("reads the checked-out commit", () => {
    expect(headOf(resolve(import.meta.dir, "../../.."))).toMatch(/^[0-9a-f]{40}$/);
    expect(headOf("/nonexistent-ledger-dir")).toBeNull();
  });
});
