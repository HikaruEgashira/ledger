import { expect, test } from "bun:test";
import type { Card } from "./dashboard.ts";
import { lanes } from "./timeline.ts";

const NOW = Date.parse("2026-12-01T00:00:00Z");
const day = (n: number) => new Date(NOW - n * 864e5).toISOString();
const card = (o: Partial<Card>): Card => ({
  url: "https://github.com/o/r/pull/1",
  repository: "o/r",
  pr_number: 1,
  status: "queued",
  priority: null,
  title: null,
  author: null,
  action: null,
  last_error: null,
  updated_at: null,
  added_at: null,
  approved_at: null,
  changes_requested_at: null,
  merged_at: null,
  completed_at: null,
  ...o,
});

test("splits phases at approval and merge and ends at completion", () => {
  const [l] = lanes([card({ added_at: day(10), approved_at: day(8), merged_at: day(5), completed_at: day(2), status: "completed" })], "day", NOW).lanes;
  expect(l.open).toBe(false);
  expect(l.segments.map((s) => [s.phase, (NOW - s.from) / 864e5, (NOW - s.to) / 864e5])).toEqual([
    ["added", 10, 8],
    ["approved", 8, 5],
    ["merged", 5, 2],
  ]);
});

test("open cards run to now and older ones are clipped to the window", () => {
  const { from, lanes: ls } = lanes([card({ added_at: day(45), approved_at: day(40) })], "day", NOW);
  expect(ls[0].open).toBe(true);
  expect(ls[0].segments).toEqual([{ phase: "approved", from, to: NOW }]);
});

test("drops cards finished before the window or without intake time, newest first", () => {
  const r = lanes(
    [
      card({ url: "old", added_at: day(50), completed_at: day(40) }),
      card({ url: "none" }),
      card({ url: "a", added_at: day(3) }),
      card({ url: "b", added_at: day(1) }),
    ],
    "day",
    NOW,
  );
  expect(r.lanes.map((l) => l.card.url)).toEqual(["b", "a"]);
});
