#!/usr/bin/env bun
// Adapter that runs a codex CLI as a ledger worker: codex-runner.ts <session-id> <effort|""> <stream|json> <prompt> <codex argv...>
// ledger reads only `{"type":"result"}` lines (docs/agent-runner.md), so codex's own JSONL passes through and this
// adds the init and result lines in the primary runner's shape.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const EFFORT: Record<string, string> = { low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "xhigh" };

export function codexArgv(codex: string[], effort: string, prompt: string, lastFile: string): string[] {
  const e = EFFORT[effort];
  return [...codex, "--json", "-o", lastFile, ...(e ? ["-c", `model_reasoning_effort="${e}"`] : []), prompt];
}

if (import.meta.main) {
  const [sid, effort, mode, prompt, ...codex] = process.argv.slice(2);
  if (!sid || !prompt || !codex.length) {
    console.error("usage: codex-runner.ts <session-id> <effort> <stream|json> <prompt> <codex argv...>");
    process.exit(78);
  }
  const dir = mkdtempSync(join(tmpdir(), "ledger-codex-"));
  const last = join(dir, "last.txt");
  const json = mode === "json";
  if (!json) console.log(JSON.stringify({ type: "system", subtype: "init", session_id: sid, runner: "codex" }));
  const p = Bun.spawn(codexArgv(codex, effort ?? "", prompt, last), { stdin: "ignore", stdout: json ? "ignore" : "inherit", stderr: "inherit" });
  const code = await p.exited;
  let result = "";
  try {
    result = readFileSync(last, "utf8").trim();
  } catch {}
  rmSync(dir, { recursive: true, force: true });
  console.log(JSON.stringify({ type: "result", subtype: code === 0 ? "success" : "error", is_error: code !== 0, result, session_id: sid, runner: "codex" }));
  process.exit(code);
}
