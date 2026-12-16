import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as store from "./store.ts";

const dir = () => mkdtempSync(join(tmpdir(), "store-"));

describe("store", () => {
  it("keeps rows, maps, docs and logs in their own tables", () => {
    const root = dir();
    store.setRows(join(root, "tasks"), [{ id: "b", status: "open" }, { id: "a", status: "done" }], (r) => r.id);
    expect(store.rows(join(root, "tasks")).map((r) => r.id)).toEqual(["b", "a"]);
    store.updateMap(join(root, "queue"), (m) => ({ ...m, u: { url: "u", state: "waiting" } }));
    store.append(join(root, "runs"), { at: "1" }, { at: "2" });
    store.setDoc(join(root, "scheduler"), { last: {} });
    const db = store.storeDb(root);
    expect(db.query("SELECT key, status FROM tasks ORDER BY key").all()).toEqual([{ key: "a", status: "done" }, { key: "b", status: "open" }]);
    expect(db.query("SELECT state FROM queue").get()).toEqual({ state: "waiting" });
    expect(store.rows(join(root, "runs")).map((r) => r.at)).toEqual(["1", "2"]);
    expect(store.doc<unknown>(join(root, "scheduler"), null)).toEqual({ last: {} });
    expect(() => store.rows(join(root, "pull_requests.jsonl"))).toThrow(/invalid collection name/);
  });

  it("moves the legacy text store and on-disk files into tables once", () => {
    const root = dir();
    const legacy = new Database(join(root, store.DB_FILE), { create: true });
    legacy.exec("CREATE TABLE files (name TEXT PRIMARY KEY, body TEXT NOT NULL, mtime REAL NOT NULL); CREATE TABLE records (file TEXT, key TEXT, data TEXT, synced_at TEXT)");
    legacy.query("INSERT INTO files VALUES (?, ?, 1)").run("pull_requests.jsonl", '{"url":"u1","status":"queued"}\n{"url":"u2","status":"approved"}\n');
    legacy.query("INSERT INTO files VALUES (?, ?, 1)").run("logs/queue.json", '{"u1":{"url":"u1","state":"done"}}');
    legacy.query("INSERT INTO files VALUES (?, ?, 1)").run("logs/review-poller/last_poll.txt", "2026-01-01T00:00:00Z\n");
    legacy.close();
    mkdirSync(join(root, "logs"));
    writeFileSync(join(root, "logs/runs.jsonl"), '{"at":"x"}\n');
    const db = store.storeDb(root);
    expect(db.query("SELECT status, COUNT(*) n FROM pull_requests GROUP BY status ORDER BY status").all()).toEqual([{ status: "approved", n: 1 }, { status: "queued", n: 1 }]);
    expect(store.map(join(root, "queue"))).toEqual({ u1: { url: "u1", state: "done" } });
    expect(store.doc(join(root, "poller_last_poll"), "")).toBe("2026-01-01T00:00:00Z");
    expect(store.rows(join(root, "runs"))).toEqual([{ at: "x" }]);
    expect(existsSync(join(root, "logs/runs.jsonl"))).toBe(false);
    expect(db.query("SELECT name FROM sqlite_master WHERE name IN ('files', 'records')").all()).toEqual([]);
  });
});
