import { describe, expect, test } from "bun:test";
import { oneShot } from "./worker.ts";
import { SCOPE_MODEL } from "./tiers.ts";

test("oneShot swaps model/effort/output and the prompt", () => {
  const cmd = ["env", "claude", "--model", "sonnet", "--output-format", "stream-json", "--verbose", "-p", "old"];
  expect(oneShot(cmd, "hi", { model: "opus", effort: "low", json: true })).toEqual(["env", "claude", "--model", "opus", "--effort", "low", "--output-format", "json", "-p", "hi"]);
  expect(oneShot(cmd, "hi")).toEqual([...cmd.slice(0, -1), "hi"]);
});

test("conflict scope resolves to haiku at high effort", () => {
  expect(SCOPE_MODEL["authored-conflicting"]).toEqual({ model: "haiku", effort: "high" });
  const cmd = ["claude", "--model", "opus", "-p", "old"];
  expect(oneShot(cmd, "x", SCOPE_MODEL["authored-conflicting"])).toEqual(["claude", "--model", "haiku", "--effort", "high", "-p", "x"]);
});

import { fallbackActive, fallbackPrompt, runnerArgs, toFallback } from "./worker.ts";
import { codexArgv } from "./codex-runner.ts";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as pjoin } from "node:path";

describe("fallback runner", () => {
  const codex = ["codex", "exec"];
  const claude = ["claude", "--permission-mode", "auto", "--effort", "low", "--session-id", "s1", "-p", "/review-ledger-prs go https://x/pull/1"];
  const root = mkdtempSync(pjoin(tmpdir(), "fb-"));
  test("inactive without fallback_worker_command or a future fallback_until", () => {
    expect(fallbackActive({ fallback_until: "2999-01-01T00:00:00Z" }, 0, root)).toBe(false);
    expect(fallbackActive({ fallback_worker_command: codex, fallback_until: "2000-01-01T00:00:00Z" }, Date.now(), root)).toBe(false);
    expect(runnerArgs(claude, { fallback_worker_command: codex }, Date.now(), root)).toEqual(claude);
  });
  test("active until fallback_until, and while the primary is paused", () => {
    expect(fallbackActive({ fallback_worker_command: codex, fallback_until: "2999-01-01T00:00:00Z" }, Date.now(), root)).toBe(true);
    const r2 = mkdtempSync(pjoin(tmpdir(), "fb-"));
    mkdirSync(pjoin(r2, "logs/review-poller"), { recursive: true });
    writeFileSync(pjoin(r2, "logs/review-poller/rate-limit.json"), JSON.stringify({ until: "2999-01-01T00:00:00Z" }));
    expect(fallbackActive({ fallback_worker_command: codex }, Date.now(), r2)).toBe(true);
  });
  test("translates session, effort and slash prompt", () => {
    const a = toFallback(claude, codex, "bun")!;
    expect(a.slice(2)).toEqual(["s1", "low", "stream", "Read skills/review-ledger-prs/SKILL.md and follow it. go https://x/pull/1", ...codex]);
    expect(fallbackPrompt("plain text")).toBe("plain text");
    expect(toFallback([...claude.slice(0, -2), "--output-format", "json", "-p", "q"], codex, "bun")![4]).toBe("json");
  });
  test("primary-only runs stay on the primary", () => {
    expect(toFallback(["claude", "--resume", "s", "-p", "n"], codex)).toBeNull();
    expect(toFallback(["claude", "--disallowedTools", "Bash", "-p", "n"], codex)).toBeNull();
  });
  test("codexArgv maps effort and asks for JSONL plus the last message", () => {
    expect(codexArgv(codex, "max", "p", "/t/l")).toEqual(["codex", "exec", "--json", "-o", "/t/l", "-c", 'model_reasoning_effort="xhigh"', "p"]);
    expect(codexArgv(codex, "", "p", "/t/l")).toEqual(["codex", "exec", "--json", "-o", "/t/l", "p"]);
  });
});
