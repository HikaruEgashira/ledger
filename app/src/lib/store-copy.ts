// Copies a store to a new state directory for scripts/install-launchd.sh. The source's rows are only read.
import { Database } from "bun:sqlite";
import { existsSync, renameSync, rmSync } from "node:fs";

function open(file: string): Database {
  // Not readonly: a WAL store without its -shm file cannot be opened that way.
  const db = new Database(file, { readwrite: true, create: false, strict: true });
  db.exec("PRAGMA busy_timeout = 60000");
  return db;
}

/** The command line of a live process, or "" when it is gone. */
const commandOf = (pid: number): string => Bun.spawnSync(["ps", "-ww", "-o", "command=", "-p", String(pid)]).stdout.toString();

/** Queue jobs whose worker still runs: it would go on writing to the old store after the copy. */
export function runningWorkers(file: string, command = commandOf): string[] {
  const db = open(file);
  try {
    if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'queue'").get()) return [];
    return db.query<{ url: string; pid: number }, []>("SELECT data ->> '$.url' url, data ->> '$.pid' pid FROM queue WHERE data ->> '$.state' = 'running' AND data ->> '$.pid' > 0").all()
      .filter((j) => command(j.pid).includes(j.url)).map((j) => j.url);
  } finally { db.close(); }
}

function refuseRunning(file: string): void {
  const urls = runningWorkers(file);
  if (urls.length) throw new Error(`workers still write to ${file}; stop serve and wait for them (docs/state-directory.md): ${urls.join(" ")}`);
}

/** One consistent snapshot, WAL included, that appears at `to` only once complete. */
export function copyStore(from: string, to: string): void {
  if (existsSync(to)) throw new Error(`${to} already exists`);
  const part = `${to}.partial`;
  rmSync(part, { force: true });
  const db = open(from);
  try { db.query("VACUUM INTO ?").run(part); } finally { db.close(); }
  renameSync(part, to);
}

if (import.meta.main) {
  const [cmd, from, to] = process.argv.slice(2);
  try {
    if (cmd === "check" && from) refuseRunning(from);
    else if (cmd === "copy" && from && to) { refuseRunning(from); copyStore(from, to); }
    else throw new Error("usage: store-copy.ts check DB | copy DB NEW_DB");
  } catch (e) {
    console.error(`error: ${(e as Error).message}`);
    process.exitCode = 1;
  }
}
