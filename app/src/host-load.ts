// Samples machine load without root: load average, per-process CPU from ps, and the thermal speed limit pmset reports.
import type { Database } from "bun:sqlite";
import { cpus, loadavg } from "node:os";
import { basename } from "node:path";

const RETENTION_MS = 30 * 86_400_000;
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
  const top = [...procs].map(([name, pct]) => ({ name, pct: Math.round(pct * 10) / 10 })).sort((a, b) => b.pct - a.pct).slice(0, 5);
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

export function storeLoad(db: Database, s: LoadSample) {
  db.transaction(() => {
    db.query("INSERT OR REPLACE INTO host_load (time, load1, cores, cpu, speed_limit) VALUES (?, ?, ?, ?, ?)").run(s.time, s.load1, s.cores, s.cpu, s.limit);
    const ins = db.query("INSERT OR REPLACE INTO host_load_top (time, rank, name, pct) VALUES (?, ?, ?, ?)");
    s.top.forEach((p, i) => ins.run(s.time, i, p.name, p.pct));
    db.query("DELETE FROM host_load WHERE time < ?").run(s.time - RETENTION_MS);
    db.query("DELETE FROM host_load_top WHERE time < ?").run(s.time - RETENTION_MS);
  })();
}

export function loadHistory(db: Database, hours: number, now = Date.now()) {
  const rows = db.query<{ time: number; load1: number; cores: number; cpu: number; speed_limit: number | null }, [number]>(
    "SELECT time, load1, cores, cpu, speed_limit FROM host_load WHERE time >= ? ORDER BY time").all(now - hours * 3_600_000);
  const last = rows.at(-1);
  const top = last ? db.query<{ name: string; pct: number }, [number]>("SELECT name, pct FROM host_load_top WHERE time = ? ORDER BY rank").all(last.time) : [];
  return { rows: rows.map(r => ({ time: r.time, load: r.load1, cpu: r.cpu, limit: r.speed_limit, cores: r.cores })), top };
}
