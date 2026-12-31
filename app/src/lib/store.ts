// SQLite is the only store: each collection is a table in review-factory.db, one row per record.
// A collection is addressed by `<dir>/<name>`: <dir> picks the database (review-factory.db beside it), <name> the table.
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { STATE_ROOT } from "./paths.ts";
import { migrate } from "./store-migrate.ts";

export const DB_FILE = "review-factory.db";

/** Columns every collection table derives from its payload, so SQL can filter and sort without parsing it. */
const DERIVED: Record<string, string> = {
  url: "$.url",
  id: "$.id",
  status: "$.status",
  kind: "$.kind",
  state: "$.state",
  event: "$.event",
  at: "$.at",
};
/** Extra derived columns per collection. */
const EXTRA: Record<string, Record<string, string>> = {
  pull_requests: { repository: "$.repository", priority: "$.priority", added_at: "$.added_at", updated_at: "$.live.updatedAt" },
  authored_prs: { repository: "$.repository" },
  tasks: { ball: "$.ball", source: "$.source", updated_at: "$.updated_at" },
};

export function schema(db: Database): Database {
  db.exec(`
    PRAGMA busy_timeout = 60000;
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS collections (name TEXT PRIMARY KEY, mtime REAL NOT NULL);
    CREATE TABLE IF NOT EXISTS docs (name TEXT PRIMARY KEY, data BLOB NOT NULL, mtime REAL NOT NULL);
    CREATE TABLE IF NOT EXISTS logs (id INTEGER PRIMARY KEY, source TEXT NOT NULL, level TEXT NOT NULL, ts TEXT, msg TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS logs_ts ON logs (ts);
    CREATE TABLE IF NOT EXISTS log_links (log_id INTEGER NOT NULL REFERENCES logs (id) ON DELETE CASCADE, url TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS log_links_url ON log_links (url);
    CREATE INDEX IF NOT EXISTS log_links_log ON log_links (log_id);
    CREATE TABLE IF NOT EXISTS log_cursor (path TEXT PRIMARY KEY, offset INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS worker_sessions (session_id TEXT PRIMARY KEY, links TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS threads (url TEXT PRIMARY KEY, id TEXT NOT NULL, source TEXT NOT NULL, scope TEXT, messages TEXT NOT NULL, activity TEXT NOT NULL, fetched_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS host_load (time INTEGER PRIMARY KEY, load1 REAL NOT NULL, cores INTEGER NOT NULL, cpu REAL NOT NULL, speed_limit INTEGER);
    CREATE TABLE IF NOT EXISTS gh_rate_hourly (hour TEXT PRIMARY KEY, core_min INTEGER, graphql_min INTEGER, http_403 INTEGER NOT NULL DEFAULT 0, http_429 INTEGER NOT NULL DEFAULT 0, other INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS host_load_top (time INTEGER NOT NULL, rank INTEGER NOT NULL, name TEXT NOT NULL, pct REAL NOT NULL, PRIMARY KEY (time, rank));
  `);
  migrate(db, ensureTable);
  return db;
}

const NAME_RE = /^[a-z][a-z0-9_]*$/;
const made = new WeakMap<Database, Set<string>>();

/** Creates the collection table `name` (payload in a JSONB column, derived columns for filtering). */
export function ensureTable(db: Database, name: string): void {
  if (!NAME_RE.test(name)) throw new Error(`invalid collection name: ${name}`);
  let set = made.get(db);
  if (!set) made.set(db, (set = new Set()));
  if (set.has(name)) return;
  const cols = Object.entries({ ...DERIVED, ...(EXTRA[name] ?? {}) })
    .map(([c, p]) => `, ${c} GENERATED ALWAYS AS (data ->> '${p}') VIRTUAL`)
    .join("");
  db.exec(`CREATE TABLE IF NOT EXISTS ${name} (key TEXT PRIMARY KEY, pos INTEGER NOT NULL, data BLOB NOT NULL${cols})`);
  db.exec(`CREATE INDEX IF NOT EXISTS ${name}_pos ON ${name} (pos)`);
  for (const c of ["status", "url", "at"]) db.exec(`CREATE INDEX IF NOT EXISTS ${name}_${c} ON ${name} (${c})`);
  // A rejected answer can roll back a table created during the first read.
  if (!db.inTransaction) set.add(name);
}

const dbs = new Map<string, Database>();
export function storeDb(dir = STATE_ROOT): Database {
  const file = resolve(dir, DB_FILE);
  let db = dbs.get(file);
  if (!db) {
    if (resolve(dir) === STATE_ROOT) mkdirSync(STATE_ROOT, { recursive: true });
    dbs.set(file, (db = schema(new Database(file, { create: true, strict: true }))));
  }
  return db;
}

/** The database and table a collection path names. */
function locate(path: string): { db: Database; name: string } {
  const abs = resolve(path);
  const db = storeDb(dirname(abs));
  const name = basename(abs).replace(/-/g, "_");
  return { db, name };
}

/** The store a collection path lives in. */
export const dbFor = (path: string): Database => locate(path).db;

type Key = (row: any, i: number) => string;
const defaultKey: Key = (r, i) => String(r?.url ?? r?.id ?? i);

const touch = (db: Database, name: string) =>
  db.query("INSERT INTO collections (name, mtime) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET mtime = excluded.mtime").run(name, Date.now());

function readRows(db: Database, name: string): [string, any][] {
  ensureTable(db, name);
  return db.query<{ key: string; data: string }, []>(`SELECT key, json(data) data FROM ${name} ORDER BY pos, rowid`).all().map((r) => [r.key, JSON.parse(r.data)]);
}

function writeRows(db: Database, name: string, entries: [string, unknown][]): void {
  ensureTable(db, name);
  db.exec(`DELETE FROM ${name}`);
  const ins = db.query(`INSERT OR REPLACE INTO ${name} (key, pos, data) VALUES (?, ?, jsonb(?))`);
  entries.forEach(([k, v], i) => ins.run(k, i, JSON.stringify(v)));
  touch(db, name);
}

const tx = <T>(db: Database, f: () => T): T => {
  let out!: T;
  db.transaction(() => {
    out = f();
  }).immediate();
  return out;
};

/** The rows of a collection, in stored order. */
export function rows<T = any>(path: string): T[] {
  const { db, name } = locate(path);
  return readRows(db, name).map(([, v]) => v as T);
}

/** Read an existing collection without creating a store, running migrations or ensuring tables. */
export function snapshot<T>(path: string): T[] {
  const name = basename(path).replace(/-/g, "_");
  if (!NAME_RE.test(name)) throw new Error(`invalid collection name: ${name}`);
  const db = new Database(resolve(dirname(path), DB_FILE), { readonly: true, strict: true });
  try {
    return db.query<{ data: string }, []>(`SELECT json(data) data FROM ${name} ORDER BY pos, rowid`).all().map(({ data }) => JSON.parse(data));
  } finally { db.close(); }
}

/** Replaces a collection's rows; `key` names each row (url, id, else its index). */
export function setRows(path: string, list: unknown[], key: Key = defaultKey): void {
  const { db, name } = locate(path);
  tx(db, () => writeRows(db, name, list.map((r, i) => [key(r, i), r])));
}

/** Read-modify-write of a collection's rows under one write transaction. */
export function updateRows<T = any>(path: string, f: (rows: T[]) => T[], key: Key = defaultKey): T[] {
  const { db, name } = locate(path);
  return tx(db, () => {
    const next = f(readRows(db, name).map(([, v]) => v as T));
    writeRows(db, name, next.map((r, i) => [key(r, i), r]));
    return next;
  });
}

/** Appends events to a log collection. */
export function append(path: string, ...events: unknown[]): void {
  if (!events.length) return;
  const { db, name } = locate(path);
  tx(db, () => {
    ensureTable(db, name);
    const pos = db.query<{ n: number | null }, []>(`SELECT MAX(pos) n FROM ${name}`).get()?.n ?? -1;
    const ins = db.query(`INSERT INTO ${name} (key, pos, data) VALUES (?, ?, jsonb(?))`);
    events.forEach((e, i) => ins.run(`${pos + 1 + i}`, pos + 1 + i, JSON.stringify(e)));
    touch(db, name);
  });
}

/** A keyed collection as an object. */
export function map<T = any>(path: string): Record<string, T> {
  const { db, name } = locate(path);
  return Object.fromEntries(readRows(db, name)) as Record<string, T>;
}

export function setMap(path: string, m: Record<string, unknown>): void {
  const { db, name } = locate(path);
  tx(db, () => writeRows(db, name, Object.entries(m)));
}

export function updateMap<T = any>(path: string, f: (m: Record<string, T>) => Record<string, T>): Record<string, T> {
  const { db, name } = locate(path);
  return tx(db, () => {
    const next = f(Object.fromEntries(readRows(db, name)) as Record<string, T>);
    writeRows(db, name, Object.entries(next));
    return next;
  });
}

/** A single stored value (state, cursor, marker). */
export function doc<T>(path: string, fallback: T): T {
  const { db, name } = locate(path);
  const r = db.query<{ data: string }, [string]>("SELECT json(data) data FROM docs WHERE name = ?").get(name);
  return r ? (JSON.parse(r.data) as T) : fallback;
}

export function setDoc(path: string, v: unknown): void {
  const { db, name } = locate(path);
  db.query("INSERT INTO docs (name, data, mtime) VALUES (?, jsonb(?), ?) ON CONFLICT (name) DO UPDATE SET data = excluded.data, mtime = excluded.mtime").run(name, JSON.stringify(v), Date.now());
}

export function deleteDoc(path: string): void {
  const { db, name } = locate(path);
  db.query("DELETE FROM docs WHERE name = ?").run(name);
}

export function hasDoc(path: string): boolean {
  const { db, name } = locate(path);
  return !!db.query("SELECT 1 FROM docs WHERE name = ?").get(name);
}

/** Last write to a collection or doc, in ms (0 when never written). */
export function mtime(path: string): number {
  const { db, name } = locate(path);
  const c = db.query<{ mtime: number }, [string]>("SELECT mtime FROM collections WHERE name = ?").get(name)?.mtime ?? 0;
  const d = db.query<{ mtime: number }, [string]>("SELECT mtime FROM docs WHERE name = ?").get(name)?.mtime ?? 0;
  return Math.max(c, d);
}

if (import.meta.main) {
  const [cmd, name] = process.argv.slice(2);
  const db = storeDb();
  if (cmd === "tables") {
    for (const { name: t } of db.query<{ name: string }, []>("SELECT name FROM collections ORDER BY name").all())
      console.log(`${t}\t${db.query<{ n: number }, []>(`SELECT COUNT(*) n FROM ${t}`).get()!.n}`);
    for (const { name: d } of db.query<{ name: string }, []>("SELECT name FROM docs ORDER BY name").all()) console.log(`${d}\tdoc`);
  } else if (cmd === "rows" && name) {
    const isDoc = db.query("SELECT 1 FROM docs WHERE name = ?").get(name);
    if (isDoc) console.log(JSON.stringify(doc(resolve(STATE_ROOT, name), null), null, 1));
    else for (const r of rows(resolve(STATE_ROOT, name))) console.log(JSON.stringify(r));
  } else {
    console.error("usage: bun app/src/lib/store.ts tables | rows <table>   (or query review-factory.db with sqlite3)");
    process.exit(2);
  }
}
