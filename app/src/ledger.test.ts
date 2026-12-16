import { describe, expect, it } from "bun:test";
import { LedgerError, checkLedger, toCard } from "./ledger.ts";

const row = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  schema_version: 1,
  repository: "example-org/x",
  pr_number: 1,
  url: "https://github.com/example-org/x/pull/1",
  status: "queued",
  priority: 0,
  added_at: "2026-10-01T00:00:00Z",
  ...over,
});

describe("checkLedger", () => {
  it("accepts valid rows", () => expect(checkLedger([row()])).toHaveLength(1));
  it.each([
    ["non-object", ["{"]],
    ["non example-org owner", [row({ url: "https://github.com/other/x/pull/1", repository: "other/x" })]],
    ["URL mismatch", [row({ pr_number: 2 })]],
    ["unknown status", [row({ status: "nope" })]],
    ["missing field", [{ url: "https://github.com/example-org/x/pull/1" }]],
    ["duplicate URL", [row(), row()]],
  ])("rejects %s", (_, rows) => expect(() => checkLedger(rows)).toThrow(LedgerError));
});

describe("toCard", () => {
  it("flattens nested timestamps", () => {
    const c = toCard({
      ...row(),
      approval: { approved_at: "a" },
      delivery: { merge: { merged_at: "m" }, completed_at: "c" },
      live: { title: "t", author: { login: "u" } },
    });
    expect([c.approved_at, c.merged_at, c.completed_at, c.title, c.author]).toEqual([
      "a",
      "m",
      "c",
      "t",
      "u",
    ]);
  });
});
