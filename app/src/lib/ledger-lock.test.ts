import { expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withLedgerLock } from "./util.ts";

const UTIL = join(import.meta.dir, "util.ts");

it("waits for an owner that has created the pid file but not written it yet", async () => {
  const ledger = join(mkdtempSync(join(tmpdir(), "lock-")), "rows");
  const dir = ledger + ".lock.d";
  mkdirSync(dir);
  writeFileSync(join(dir, "pid"), "");
  const code = `import { withLedgerLock } from ${JSON.stringify(UTIL)}; console.log("waiting"); withLedgerLock(${JSON.stringify(ledger)}, () => console.log("acquired"));`;
  const child = Bun.spawn([process.execPath, "-e", code], { stdout: "pipe", stderr: "inherit" });
  const out = child.stdout.getReader();
  expect(new TextDecoder().decode((await out.read()).value)).toBe("waiting\n");
  await Bun.sleep(300);
  expect(existsSync(dir)).toBe(true);
  expect(child.exitCode).toBeNull();
  rmSync(dir, { recursive: true });
  expect(new TextDecoder().decode((await out.read()).value)).toBe("acquired\n");
  expect(await child.exited).toBe(0);
});

it("leaves a lock that another process owns when it finishes", () => {
  const ledger = join(mkdtempSync(join(tmpdir(), "lock-")), "rows");
  const pid = join(ledger + ".lock.d", "pid");
  withLedgerLock(ledger, () => writeFileSync(pid, "1"));
  expect(readFileSync(pid, "utf8")).toBe("1");
});

it("releases its own lock", () => {
  const ledger = join(mkdtempSync(join(tmpdir(), "lock-")), "rows");
  expect(withLedgerLock(ledger, () => 1)).toBe(1);
  expect(existsSync(ledger + ".lock.d")).toBe(false);
});
