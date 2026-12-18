import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { schema } from "./lib/store.ts";
import { loadHistory, parsePs, parseTherm, storeLoad } from "./host-load.ts";

test("parsePs merges same-named processes and averages over cores", () => {
  const r = parsePs("%CPU COMM\n 120.0 /opt/a/bin/agent\n 30.0 /usr/bin/agent\n 10.0 bun\n", 4);
  expect(r.top[0]).toEqual({ name: "agent", pct: 150 });
  expect(r.cpu).toBe(40);
});

test("parseTherm reads the speed limit and leaves it empty when unreported", () => {
  expect(parseTherm("CPU_Speed_Limit \t= 80\n")).toBe(80);
  expect(parseTherm("Note: No CPU power status has been recorded")).toBeNull();
});

test("storeLoad keeps history and the latest top list", () => {
  const db = schema(new Database(":memory:", { strict: true }));
  storeLoad(db, { time: 1000, load1: 2, cores: 8, cpu: 10, limit: null, top: [{ name: "a", pct: 5 }] });
  storeLoad(db, { time: 2000, load1: 3, cores: 8, cpu: 20, limit: 90, top: [{ name: "b", pct: 9 }] });
  const h = loadHistory(db, 1, 3000);
  expect(h.rows.map(r => r.cpu)).toEqual([10, 20]);
  expect(h.top).toEqual([{ name: "b", pct: 9 }]);
});
