import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gate, readLog, stats, type Event } from "./escalation.ts";

const now = Date.parse("2026-12-03T00:00:00Z");
const search: Event = { event: "search", id: "s1", at: "2026-12-02T23:30:00Z", query: "GuardDuty", hits: [] };
const tmp = () => join(mkdtempSync(join(tmpdir(), "esc-")), "e.jsonl");

test("outside the scope is refused and logged", () => {
  const p = tmp();
  expect(() => gate("t1", "GuardDuty を有効化しますか", { planSearch: "s1" }, [search], now, p)).toThrow("--kind");
  expect(() => gate("t1", "GuardDuty を有効化しますか", { kind: "cost", monthlyUsd: "30", planSearch: "s1" }, [search], now, p)).toThrow("閾値");
  expect(readLog(p).map((e) => e.event)).toEqual(["refused", "refused"]);
});

test("the plan search is required and fresh", () => {
  const p = tmp();
  expect(() => gate("t1", "q", { kind: "irreversible" }, [search], now, p)).toThrow("計画");
  expect(() => gate("t1", "q", { kind: "irreversible", planSearch: "s1" }, [search], now + 3 * 3_600_000, p)).toThrow("古い");
});

test("in scope passes with its kind in the question", () => {
  const p = tmp();
  expect(gate("t1", "Shield Advanced?", { kind: "cost", monthlyUsd: "3000", planSearch: "s1" }, [search], now, p)).toBe("[費用 月 3000 ドル] Shield Advanced?");
  expect(gate("t2", "S3 を消す?", { kind: "irreversible", planSearch: "s1" }, [search], now, p)).toBe("[不可逆] S3 を消す?");
  const s = stats([...readLog(p), { event: "resolved", id: "s1", at: "2026-12-03T00:00:00Z", ref: "t3", by: "https://github.com/gh-intel/landing-zone/issues/203" }]);
  expect(s["2026-11-30"]).toEqual({ dispatched: 2, resolved_by_plan: 1, refused: 0, plan_ratio: 1 / 3 });
});
