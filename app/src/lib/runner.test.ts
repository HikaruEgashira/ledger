import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { claude, codex, events, runnerFor } from "./runner.ts";

const CX = ["/opt/homebrew/bin/codex", "exec", "--json", "--approve-for-me", "old"];
const CL = ["claude", "--output-format", "stream-json", "--verbose", "-p", "old"];

describe("runnerFor", () => {
  it("picks Codex for codex exec and Claude Code otherwise", () => {
    expect(runnerFor(CX)).toBe(codex);
    expect(runnerFor(CL)).toBe(claude);
  });
});

describe("codex adapter", () => {
  it("replaces the positional prompt, resumes by thread, assigns its own session", () => {
    const NA = [CX[0]!, "exec", "--disable", "apps", ...CX.slice(2, -1)];
    expect(codex.prompt(CX, "p", { model: "opus" })).toEqual([...NA, "p"]);
    expect(codex.prompt([...NA, "old"], "p")).toEqual([...NA, "p"]);
    expect(codex.resume(CX, "t1", "go")).toEqual([...NA, "resume", "t1", "go"]);
    expect(codex.resume([...CX.slice(0, -1), "resume", "t0", "x"], "t1", "go")).toEqual([...NA, "resume", "t1", "go"]);
    expect(codex.pin(CX, "s")).toBeNull();
    expect(codex.deny(CX, ["Edit"])).toBeNull();
  });
  it("hands ledger's marks to the tool shell, before a resume subcommand", () => {
    const out = codex.shellEnv(codex.resume(CX, "t1", "go"), { LEDGER_JOB: "1", QUEUE_URL: "https://example.com/pull/1" });
    expect(out.slice(1, 6)).toEqual(["exec", "-c", 'shell_environment_policy.set.LEDGER_JOB="1"', "-c", 'shell_environment_policy.set.QUEUE_URL="https://example.com/pull/1"']);
    expect(out.slice(-3)).toEqual(["resume", "t1", "go"]);
    expect(claude.shellEnv(CL, { LEDGER_JOB: "1" })).toEqual(CL);
  });
  it("opens the SSH agent socket in the sandbox profile Codex runs with", () => {
    const home = mkdtempSync(join(tmpdir(), "codex-home-")), before = process.env.CODEX_HOME;
    const run = (toml: string) => {
      writeFileSync(join(home, "config.toml"), toml);
      return codex.shellEnv(CX, { SSH_AUTH_SOCK: "/private/var/run/a b/Listeners" }).filter((x) => x.startsWith("permissions."));
    };
    process.env.CODEX_HOME = home;
    try {
      expect(run('default_permissions = "dev"')).toEqual(['permissions.dev.network.unix_sockets={"/private/var/run/a b/Listeners"="allow"}']);
      expect(run('default_permissions = ":workspace"')).toEqual([]);
      expect(run("")).toEqual([]);
      expect(run("broken = ")).toEqual([]);
    } finally {
      if (before === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = before;
      rmSync(home, { recursive: true, force: true });
    }
  });
  it("reads session, turns, messages and rate limits from JSONL", () => {
    const es = events([
      '{"type":"thread.started","thread_id":"t1"}',
      '{"type":"item.completed","item":{"type":"agent_message","text":"done"}}',
      '{"type":"turn.completed","usage":{}}',
      '{"type":"turn.failed","error":{"message":"usage limit reached"}}',
    ].join("\n"));
    expect(es[0]).toEqual({ session: "t1", started: true });
    expect(es[1]!.message).toBe("done");
    expect(es[2]!.result).toEqual({ error: false, text: "" });
    expect(es[3]!.rateLimit).toBe("usage limit reached");
  });
});

describe("claude adapter", () => {
  it("pins, resumes and denies tools around -p", () => {
    expect(claude.pin(CL, "s")!.slice(-4)).toEqual(["--session-id", "s", "-p", "old"]);
    expect(claude.resume(CL, "s", "go").slice(-4)).toEqual(["--resume", "s", "-p", "go"]);
    expect(claude.deny(CL, ["Edit"])!.slice(-4)).toEqual(["--disallowedTools", "Edit", "-p", "old"]);
  });
  it("needs is_error to count a result as a finished turn", () => {
    expect(claude.parse('{"type":"result","session_id":"s","result":"x"}')!.result).toBeUndefined();
    expect(claude.parse('{"type":"result","session_id":"s","is_error":true,"result":"boom","api_error_status":429}')).toMatchObject({ result: { error: true, text: "boom" }, rateLimit: "boom" });
  });
});
