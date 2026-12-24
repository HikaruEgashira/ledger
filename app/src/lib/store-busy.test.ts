import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as store from "./store.ts";

test("a new process opens and reads the store while another one is writing", () => {
  const dir = mkdtempSync(join(tmpdir(), "store-busy-")), path = join(dir, "tasks");
  try {
    store.setRows(path, [{ id: "a" }]);
    const writer = new Database(join(dir, "review-factory.db"));
    writer.exec("BEGIN IMMEDIATE");
    try {
      const code = `import { rows } from ${JSON.stringify(join(import.meta.dir, "store.ts"))}; console.log(rows(${JSON.stringify(path)}).length)`;
      const r = Bun.spawnSync([process.execPath, "-e", code], { stdout: "pipe", stderr: "pipe", timeout: 4000 });
      expect(r.stderr.toString()).not.toContain("database is locked");
      expect(r.stdout.toString()).toBe("1\n");
    } finally { writer.exec("ROLLBACK"); writer.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a store waits for the writer instead of failing at once", () => {
  const db = store.schema(new Database(":memory:"));
  expect(db.query<{ timeout: number }, []>("PRAGMA busy_timeout").get()!.timeout).toBe(60_000);
});
