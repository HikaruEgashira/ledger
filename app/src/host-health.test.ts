import { expect, test } from "bun:test";
import { hostSample, hostTickets } from "./host-health.ts";
import type { TaskRow } from "./tasks.ts";

test("missing observations keep incidents open until fresh evidence of recovery", () => {
  const rows: TaskRow[] = [];
  const line = JSON.stringify({ time: 60, pressure: "critical", disk: { free_pct: 9.99 } });
  const apply = (data: string, now: number) => hostTickets(rows, hostSample(data, now), new Date(now).toISOString());
  expect(apply(line, 60000)).toBe(true);
  expect(apply(line, 61000)).toBe(false);
  expect(apply(line, 2000000)).toBe(true);
  expect(rows.filter(r => r.ball === "theirs")).toHaveLength(3);
  expect(apply("broken", 2000001)).toBe(false);
  apply(JSON.stringify({ time: 2001, pressure: "normal", disk: { free_pct: 10 } }), 2001000);
  expect(rows.filter(r => r.ball === "done")).toHaveLength(3);
  expect(hostSample(line, 0).freshness).toBe("unknown");
});
