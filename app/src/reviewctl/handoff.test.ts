import { expect, it } from "bun:test";
import { pendingHandoff } from "./core.ts";

const row = (live: object = {}, rest: object = {}) => ({
  live: { state: "OPEN", headRefOid: "h", baseRefOid: "b", ...live },
  handoff: { head_sha: "h", base_sha: "b", at: "2026-01-01T10:00:00Z" }, ...rest,
});

it("keeps a hand-off until a verdict, a push or an answer from the author overtakes it", () => {
  expect(pendingHandoff(row())).toBe(true);
  expect(pendingHandoff(row({ authorRepliedAt: "2026-01-01T09:00:00Z" }))).toBe(true);
  expect(pendingHandoff(row({ authorRepliedAt: "2026-01-01T11:00:00Z" }))).toBe(false);
  expect(pendingHandoff(row({ headRefOid: "h2" }))).toBe(false);
  expect(pendingHandoff(row({}, { approval: { approved_at: "2026-01-01T11:00:00Z" } }))).toBe(false);
});
