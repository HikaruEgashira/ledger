import { describe, expect, it } from "bun:test";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codeMoved, headOf, runMergedMain } from "./code-version.ts";

describe("codeMoved", () => {
  it("restarts only when both commits are known and differ", () => {
    expect(codeMoved("a", "b")).toBe(true);
    expect(codeMoved("a", "a")).toBe(false);
    expect(codeMoved(null, "b")).toBe(false);
    expect(codeMoved("a", null)).toBe(false);
  });
  it("reads the checked-out commit", () => {
    expect(headOf(resolve(import.meta.dir, "../../.."))).toMatch(/^[0-9a-f]{40}$/);
    expect(headOf("/nonexistent-ledger-dir")).toBeNull();
  });
});

describe("runMergedMain", () => {
  const sh = (cwd: string, ...a: string[]) => spawnSync("git", ["-C", cwd, ...a], { encoding: "utf8" });
  const setup = () => {
    const base = mkdtempSync(join(tmpdir(), "cv-"));
    const origin = join(base, "origin");
    const work = join(base, "work");
    sh(base, "init", "-q", "-b", "main", origin);
    sh(origin, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "a");
    sh(base, "clone", "-q", origin, work);
    sh(origin, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "b");
    return { origin, work };
  };
  it("leaves a side branch for main at origin/main", () => {
    const { origin, work } = setup();
    sh(work, "checkout", "-q", "-b", "local/x");
    expect(runMergedMain(work)).toBe("left:local/x");
    expect(headOf(work)).toBe(headOf(origin));
  });
  it("fast-forwards main", () => {
    const { origin, work } = setup();
    expect(runMergedMain(work)).toBe("main");
    expect(headOf(work)).toBe(headOf(origin));
  });
  it("leaves a dirty tree alone", () => {
    const { work } = setup();
    sh(work, "checkout", "-q", "-b", "local/x");
    writeFileSync(join(work, "f"), "x");
    expect(runMergedMain(work)).toBe("dirty");
    expect(sh(work, "branch", "--show-current").stdout.trim()).toBe("local/x");
  });
});
