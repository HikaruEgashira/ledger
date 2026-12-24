import type { Database } from "bun:sqlite";
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { cpus, homedir, loadavg } from "node:os";
import { basename, join } from "node:path";
import { withLedgerLock } from "./lib/util.ts";
import { readTasks, TASK_LEDGER, writeTasks, type TaskRow } from "./tasks.ts";

// Dashboard IDs for each host chart; "host-health" in dashboard_plugins enables them all.
export const HOST_PANELS = ["host-disk", "host-memory", "host-cpu", "host-loadavg", "host-top"];
export const SAMPLED_PANELS = ["host-cpu", "host-loadavg", "host-top"];
export const expandPlugins = (ids: string[]) => ids.flatMap(id => id === "host-health" ? HOST_PANELS : [id]);

export function hostSample(line: string, now = Date.now()) {
  let row;
  try { row = JSON.parse(line); } catch { /* Missing or interrupted audit. */ }
  const time = Number.isSafeInteger(row?.time) && row.time > 0 && row.time <= 8640000000000 ? row.time * 1000 : null;
  const age = time === null ? null : now - time;
  const freshness = age === null || age < 0 ? "unknown" : age > 30 * 60_000 ? "stale" : "fresh";
  const pressure = ["normal", "warning", "critical"].includes(row?.pressure) ? String(row.pressure) : "unknown";
  const free = row?.disk?.free_pct;
  const disk = Number.isFinite(free) && free >= 0 && free <= 100 ? Number(free) : null;
  return { time, freshness, pressure, disk };
}

function auditTail() {
  const path = join(process.env.XDG_STATE_HOME || join(homedir(), ".local/state"), "resource-audit/history.jsonl");
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const length = Math.min(size, 1024 * 1024);
    const buffer = Buffer.alloc(length);
    const count = readSync(fd, buffer, 0, length, size - length);
    return buffer.toString("utf8", 0, count).trimEnd().split("\n").slice(size > length ? 1 : 0);
  } finally { closeSync(fd); }
}
export function readHost() {
  try { return hostSample(auditTail().at(-1) ?? ""); }
  catch { return hostSample(""); }
}
export function hostHistory(hours: number, now = Date.now()) {
  const start = now - Math.min(168, Math.max(1, hours)) * 3600000;
  try {
    return auditTail().slice(-2048).map(line => hostSample(line, now))
      .filter(row => row.time !== null && row.time >= start && row.time <= now)
      .map(({time, disk, pressure}) => ({time, disk, pressure})).sort((a,b) => a.time! - b.time!);
  } catch { return []; }
}

export function hostTickets(rows: TaskRow[], sample: ReturnType<typeof hostSample>, now: string) {
  const fresh = sample.freshness === "fresh";
  const conditions = [
    ["audit", !fresh || sample.pressure === "unknown" || sample.disk === null ? "観測不良" : "正常"],
    ["memory", !fresh || sample.pressure === "unknown" ? null : sample.pressure === "normal" ? "正常" : sample.pressure],
    ["disk", !fresh || sample.disk === null ? null : sample.disk < 10 ? "空き容量不足" : "正常"],
  ] as const;
  let changed = false;
  for (const [key, state] of conditions) {
    if (state === null) continue;
    const id = "host-resource:" + key;
    const old = rows.find(r => r.id === id);
    const ball = state === "正常" ? "done" : "theirs";
    if (!old && ball === "done") continue;
    const title = "ホスト " + key + " · " + (ball === "done" ? "回復" : state);
    if (old?.title === title && old.ball === ball) continue;
    const row: TaskRow = { id, source: "host-resource", axis: "review", url: "/#host-health-" + key, title,
      counterpart: "ホスト監査", ball, activity: now, synced_at: now, intake_at: old?.intake_at ?? now };
    if (old) Object.assign(old, row);
    else rows.push(row);
    changed = true;
  }
  return changed;
}

export function syncHost(sample: ReturnType<typeof hostSample>, path = TASK_LEDGER) {
  // The lock wait blocks serve's HTTP thread, so take it only when an alert changes.
  if (!hostTickets(readTasks(path), sample, new Date().toISOString())) return;
  withLedgerLock(path, () => {
    const rows = readTasks(path);
    if (hostTickets(rows, sample, new Date().toISOString())) writeTasks(path, rows);
  });
}

// Machine load sampled without root: load average, per-process CPU from ps, and the thermal speed limit pmset reports.

const RETENTION_MS = 30 * 86_400_000;
export const LOAD_INTERVAL_MS = 5 * 60_000;
const STORED_PROCESSES = 30;
const TRACKED_PROCESSES = 10;
const CHARTED_PROCESSES = 5;
export type LoadSample = { time: number; load1: number; cores: number; cpu: number; limit: number | null; top: { name: string; pct: number }[] };

export function parsePs(text: string, cores: number) {
  const procs = new Map<string, number>();
  for (const line of text.split("\n").slice(1)) {
    const m = line.trim().match(/^([\d.]+)\s+(.+)$/);
    if (!m) continue;
    const name = basename(m[2]);
    procs.set(name, (procs.get(name) ?? 0) + Number(m[1]));
  }
  const total = [...procs.values()].reduce((a, b) => a + b, 0);
  const top = [...procs].map(([name, pct]) => ({ name, pct: Math.round(pct * 10) / 10 })).sort((a, b) => b.pct - a.pct);
  return { cpu: Math.min(100, Math.round(total / Math.max(1, cores) * 10) / 10), top };
}

export const parseTherm = (text: string) => {
  const m = text.match(/CPU_Speed_Limit\s*=\s*(\d+)/);
  return m ? Number(m[1]) : null;
};

const run = (cmd: string[]) => {
  const p = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "ignore" });
  return p.success ? p.stdout.toString() : "";
};

export function sampleLoad(now = Date.now()): LoadSample {
  const cores = cpus().length;
  return { time: now, load1: Math.round(loadavg()[0] * 100) / 100, cores, ...parsePs(run(["ps", "-Ao", "pcpu,comm"]), cores), limit: parseTherm(run(["pmset", "-g", "therm"])) };
}

const heaviest = (db: Database, since: number, limit: number) => db.query<{ name: string }, [number, number]>(
  "SELECT name FROM host_load_top WHERE time >= ? GROUP BY name ORDER BY SUM(pct) DESC, name LIMIT ?").all(since, limit).map(r => r.name);

export function storeLoad(db: Database, s: LoadSample) {
  db.transaction(() => {
    db.query("INSERT OR REPLACE INTO host_load (time, load1, cores, cpu, speed_limit) VALUES (?, ?, ?, ?, ?)").run(s.time, s.load1, s.cores, s.cpu, s.limit);
    const ins = db.query("INSERT OR REPLACE INTO host_load_top (time, rank, name, pct) VALUES (?, ?, ?, ?)");
    // Charted processes keep a value in every sample; one that is not running measures 0.
    const stored = s.top.slice(0, STORED_PROCESSES);
    if (s.top.length) for (const name of heaviest(db, s.time - 86_400_000, TRACKED_PROCESSES)) {
      if (!stored.some(p => p.name === name)) stored.push(s.top.find(p => p.name === name) ?? { name, pct: 0 });
    }
    stored.forEach((p, i) => ins.run(s.time, i, p.name, p.pct));
    db.query("DELETE FROM host_load WHERE time < ?").run(s.time - RETENTION_MS);
    db.query("DELETE FROM host_load_top WHERE time < ?").run(s.time - RETENTION_MS);
  })();
}

export function loadHistory(db: Database, hours: number, now = Date.now()) {
  const rows = db.query<{ time: number; load1: number; cores: number; cpu: number; speed_limit: number | null }, [number]>(
    "SELECT time, load1, cores, cpu, speed_limit FROM host_load WHERE time >= ? ORDER BY time").all(now - hours * 3_600_000);
  const since = now - hours * 3_600_000;
  const series = db.query<{ time: number; name: string; pct: number }, [string, number]>("SELECT time, name, pct FROM host_load_top WHERE name = ? AND time >= ? ORDER BY time");
  const top = heaviest(db, since, CHARTED_PROCESSES).flatMap(name => series.all(name, since));
  return { rows: rows.map(r => ({ time: r.time, load: r.load1, cpu: r.cpu, limit: r.speed_limit, cores: r.cores })), top };
}
