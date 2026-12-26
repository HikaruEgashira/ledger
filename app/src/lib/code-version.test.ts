import { describe, expect, it, setDefaultTimeout, onTestFinished } from "bun:test";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codeMoved, followMain, headOf, restartGate, runMergedMain, syncDeps } from "./code-version.ts";

// Each test spawns git many times, past the default 5 s on a busy host.
setDefaultTimeout(30_000);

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
  it("follows origin/main only while on main", () => {
    const { origin, work } = setup();
    const before = headOf(work);
    sh(work, "checkout", "-q", "-b", "local/x");
    expect(followMain(work)).toBe("kept:local/x");
    expect(headOf(work)).toBe(before);
    sh(work, "checkout", "-q", "main");
    expect(followMain(work)).toBe("main");
    expect(headOf(work)).toBe(headOf(origin));
  });
  it("fast-forwards main", () => {
    const { origin, work } = setup();
    expect(runMergedMain(work)).toBe("main");
    expect(headOf(work)).toBe(headOf(origin));
  });
  it("leaves a side branch with edits alone", () => {
    const { work } = setup();
    sh(work, "checkout", "-q", "-b", "local/x");
    writeFileSync(join(work, "f"), "x");
    sh(work, "add", "f");
    expect(runMergedMain(work)).toBe("dirty");
    expect(sh(work, "branch", "--show-current").stdout.trim()).toBe("local/x");
  });
  const commit = (cwd: string, file: string, body: string) => {
    writeFileSync(join(cwd, file), body);
    sh(cwd, "add", file);
    sh(cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", file);
  };
  it("fast-forwards main past untracked files and edits outside the merge", () => {
    const { origin, work } = setup();
    commit(origin, "mine", "a");
    sh(work, "pull", "-q", "--ff-only");
    commit(origin, "theirs", "a");
    writeFileSync(join(work, "mine"), "edited");
    writeFileSync(join(work, "local.db"), "y");
    expect(runMergedMain(work)).toBe("main");
    expect(headOf(work)).toBe(headOf(origin));
    expect(readFileSync(join(work, "local.db"), "utf8")).toBe("y");
  });
  it("keeps an edit that the merge would overwrite", () => {
    const { origin, work } = setup();
    commit(origin, "t", "a");
    sh(work, "pull", "-q", "--ff-only");
    commit(origin, "t", "b");
    writeFileSync(join(work, "t"), "mine");
    expect(runMergedMain(work)).toBe("ff_failed");
    expect(readFileSync(join(work, "t"), "utf8")).toBe("mine");
  });
});

describe("restartGate", () => {
  const git = (cwd: string, ...a: string[]) => spawnSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=[PII:EMAIL]", ...a], { encoding: "utf8" });
  const repo = () => {
    const root = mkdtempSync(join(tmpdir(), "rg-"));
    git(root, "init", "-q", "-b", "main");
    git(root, "commit", "-q", "--allow-empty", "-m", "a");
    return root;
  };
  it("restarts without an install when the packages are the same", () => {
    const root = repo();
    const restart = restartGate(root, headOf(root), () => {}, () => "offline");
    expect(restart()).toBe(false);
    git(root, "commit", "-q", "--allow-empty", "-m", "b");
    expect(restart()).toBe(true);
  });
  it("holds the restart until new packages are installed", () => {
    const root = repo(), logs: string[] = [], results = ["offline", "offline", null];
    let installs = 0;
    const restart = restartGate(root, headOf(root), (l) => logs.push(l), () => results[installs++]!);
    expect(restart()).toBe(false);
    expect(installs).toBe(0);
    mkdirSync(join(root, "app"));
    writeFileSync(join(root, "app/bun.lock"), "x");
    git(root, "add", "app/bun.lock");
    git(root, "commit", "-q", "-m", "b");
    expect([restart(), restart(), restart()]).toEqual([false, false, true]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("offline");
  });
});

describe("an installed copy that is no checkout", () => {
  const sh = (cwd: string, ...a: string[]) => spawnSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { encoding: "utf8" });
  it("follows nothing and never restarts", () => {
    const root = mkdtempSync(join(tmpdir(), "nc-")), logs: string[] = [];
    let installs = 0;
    const restart = restartGate(root, headOf(root), (l) => logs.push(l), () => (installs++, "offline"));
    expect([followMain(root), followMain(root)]).toEqual(["not_a_checkout", "not_a_checkout"]);
    expect([restart(), restart()]).toEqual([false, false]);
    expect([installs, logs, readdirSync(root)]).toEqual([0, [], []]);
  });
  it("leaves a repository around it alone", () => {
    const base = mkdtempSync(join(tmpdir(), "nc-")), origin = join(base, "origin"), outer = join(base, "outer");
    sh(base, "init", "-q", "-b", "main", origin);
    sh(origin, "commit", "-q", "--allow-empty", "-m", "a");
    sh(base, "clone", "-q", origin, outer);
    sh(origin, "commit", "-q", "--allow-empty", "-m", "b");
    const root = join(outer, "copy"), before = headOf(outer);
    mkdirSync(root);
    let installs = 0;
    const restart = restartGate(root, headOf(root), () => {}, () => (installs++, null));
    expect(followMain(root)).toBe("not_a_checkout");
    expect(headOf(outer)).toBe(before);
    sh(outer, "commit", "-q", "--allow-empty", "-m", "c");
    expect(headOf(outer)).not.toBe(before);
    expect(restart()).toBe(false);
    expect(installs).toBe(0);
  });
  it("still follows main from a linked worktree, whose .git is a file", () => {
    const base = mkdtempSync(join(tmpdir(), "nc-")), origin = join(base, "origin"), work = join(base, "work"), linked = join(base, "linked");
    sh(base, "init", "-q", "-b", "main", origin);
    sh(origin, "commit", "-q", "--allow-empty", "-m", "a");
    sh(base, "clone", "-q", origin, work);
    sh(work, "checkout", "-q", "-b", "side");
    sh(work, "worktree", "add", "-q", linked, "main");
    sh(origin, "commit", "-q", "--allow-empty", "-m", "b");
    expect(followMain(linked)).toBe("main");
    expect(headOf(linked)).toBe(headOf(origin));
  });
});

describe("syncDeps", () => {
  it("installs a package the lockfile names and node_modules lacks, and reports a failure", () => {
    const root = mkdtempSync(join(tmpdir(), "sd-"));
    for (const d of ["app", "dep"]) mkdirSync(join(root, d));
    writeFileSync(join(root, "dep/package.json"), '{"name":"dep","version":"1.0.0"}');
    writeFileSync(join(root, "app/package.json"), '{"name":"app","dependencies":{"dep":"file:../dep"}}');
    // bun's cache is under the home directory, which a sandbox may keep read-only.
    const cache = process.env.BUN_INSTALL_CACHE_DIR;
    process.env.BUN_INSTALL_CACHE_DIR = join(root, "cache");
    onTestFinished(() => {
      if (cache === undefined) delete process.env.BUN_INSTALL_CACHE_DIR;
      else process.env.BUN_INSTALL_CACHE_DIR = cache;
    });
    expect(spawnSync(process.execPath, ["install"], { cwd: join(root, "app"), env: process.env }).status).toBe(0);
    const installed = join(root, "app/node_modules/dep/package.json");
    rmSync(join(root, "app/node_modules"), { recursive: true });
    expect(syncDeps(root)).toBeNull();
    expect(existsSync(installed)).toBe(true);
    writeFileSync(join(root, "app/package.json"), '{"name":"app","dependencies":{"dep":"file:../missing"}}');
    expect(syncDeps(root)).toBeTruthy();
  });
});
