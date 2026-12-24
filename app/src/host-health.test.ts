import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostSample, hostTickets, syncHost } from "./host-health.ts";
import { readTasks, type TaskRow } from "./tasks.ts";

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

import { Database } from "bun:sqlite";
import { schema } from "./lib/store.ts";
import { loadHistory, parsePs, parseTherm, storeLoad } from "./host-health.ts";

test("parsePs merges same-named processes and averages over cores", () => {
  const r = parsePs("%CPU COMM\n 120.0 /opt/a/bin/agent\n 30.0 /usr/bin/agent\n 10.0 bun\n", 4);
  expect(r.top[0]).toEqual({ name: "agent", pct: 150 });
  expect(r.cpu).toBe(40);
});

test("parseTherm reads the speed limit and leaves it empty when unreported", () => {
  expect(parseTherm("CPU_Speed_Limit \t= 80\n")).toBe(80);
  expect(parseTherm("Note: No CPU power status has been recorded")).toBeNull();
});

test("loadHistory returns the heaviest processes over the window as time series", () => {
  const db = schema(new Database(":memory:", { strict: true }));
  storeLoad(db, { time: 1000, load1: 2, cores: 8, cpu: 10, limit: null, top: [{ name: "a", pct: 5 }, { name: "b", pct: 1 }] });
  storeLoad(db, { time: 2000, load1: 3, cores: 8, cpu: 20, limit: 90, top: ["b", "c", "d", "e", "f", "g"].map((name, i) => ({ name, pct: 9 - i })) });
  const h = loadHistory(db, 1, 3000);
  expect(h.rows.map(r => r.cpu)).toEqual([10, 20]);
  expect(h.top.slice(0, 2)).toEqual([{ time: 1000, name: "b", pct: 1 }, { time: 2000, name: "b", pct: 9 }]);
  expect([...new Set(h.top.map(p => p.name))]).toEqual(["b", "c", "d", "e", "a"]);
  expect(h.top.filter(p => p.name === "a").map(p => p.pct)).toEqual([5, 0]);
});

test("storeLoad records a tracked process below the stored ranks and invents nothing when ps fails", () => {
  const db = schema(new Database(":memory:", { strict: true }));
  const load = { load1: 1, cores: 8, cpu: 1, limit: null };
  storeLoad(db, { ...load, time: 1000, top: [{ name: "a", pct: 900 }] });
  storeLoad(db, { ...load, time: 2000, top: [...Array.from({ length: 40 }, (_, i) => ({ name: "p" + i, pct: 5 })), { name: "a", pct: 2 }] });
  storeLoad(db, { ...load, time: 3000, top: [] });
  expect(loadHistory(db, 1, 4000).top.filter(p => p.name === "a")).toEqual([{ time: 1000, name: "a", pct: 900 }, { time: 2000, name: "a", pct: 2 }]);
});

test("host-health expands to every host chart while specific IDs stay as chosen", async () => {
  const { expandPlugins, HOST_PANELS } = await import("./host-health.ts");
  expect(expandPlugins(["ledger-flow", "host-health"])).toEqual(["ledger-flow", ...HOST_PANELS]);
  expect(expandPlugins(["host-cpu"])).toEqual(["host-cpu"]);
});

test("syncHost leaves the ledger lock alone when no alert changes", () => {
  const root = mkdtempSync(join(tmpdir(), "host-sync-"));
  const path = join(root, "tasks");
  mkdirSync(path + ".lock.d");
  writeFileSync(path + ".lock.d/pid", String(process.ppid));
  syncHost({ time: 1, freshness: "fresh", pressure: "normal", disk: 50 }, path);
  expect(readTasks(path)).toEqual([]);
});
