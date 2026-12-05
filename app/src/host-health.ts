import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { withLedgerLock } from "./lib/util.ts";
import { readTasks, TASK_LEDGER, writeTasks, type TaskRow } from "./tasks.ts";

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

export function syncHost(sample: ReturnType<typeof hostSample>) {
  withLedgerLock(TASK_LEDGER, () => {
    const rows = readTasks();
    if (hostTickets(rows, sample, new Date().toISOString())) writeTasks(TASK_LEDGER, rows);
  });
}
