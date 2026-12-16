import { expect, test } from "bun:test";
import { allCommands, commandFor, oneShot } from "./worker.ts";
import { SCOPE_MODEL } from "./tiers.ts";

test("oneShot swaps model/effort/output and the prompt", () => {
  const cmd = ["env", "claude", "--model", "sonnet", "--output-format", "stream-json", "--verbose", "-p", "old"];
  expect(oneShot(cmd, "hi", { model: "opus", effort: "low", json: true })).toEqual(["env", "claude", "--model", "opus", "--effort", "low", "--output-format", "json", "-p", "hi"]);
  expect(oneShot(cmd, "hi")).toEqual([...cmd.slice(0, -1), "hi"]);
});

test("oneShot keeps Codex JSON mode and uses its positional prompt without Claude tier flags", () => {
  const cmd = ["/opt/homebrew/bin/codex", "exec", "--json", "--approve-for-me", "old"];
  expect(oneShot(cmd, "review", { model: "opus", effort: "low", json: true })).toEqual([cmd[0], "exec", "--disable", "apps", ...cmd.slice(2, -1), "review"]);
  expect(oneShot(cmd.filter((x) => x !== "--json"), "review", { json: true })).toContain("--json");
});

test("conflict scope resolves to haiku at high effort", () => {
  expect(SCOPE_MODEL["authored-conflicting"]).toEqual({ model: "haiku", effort: "high" });
  const cmd = ["claude", "--model", "opus", "-p", "old"];
  expect(oneShot(cmd, "x", SCOPE_MODEL["authored-conflicting"])).toEqual(["claude", "--model", "haiku", "--effort", "high", "-p", "x"]);
});

test("commandFor picks the kind's override and falls back to worker_command", () => {
  const cfg = { worker_command: ["codex", "exec", "p"], worker_commands: { retro: ["claude", "-p", "p"] } };
  expect(commandFor(cfg, "retro")).toEqual(["claude", "-p", "p"]);
  expect(commandFor(cfg, "task")).toEqual(["codex", "exec", "p"]);
  expect(allCommands({ ...cfg, worker_commands: { ...cfg.worker_commands, task: ["codex", "exec", "p"] } })).toHaveLength(2);
});
