#!/usr/bin/env bun
// Build one configured runner call from config worker_command.
import { join, resolve } from "node:path";
import { localConfig } from "./org.ts";
import { runnerFor } from "./runner.ts";

const ROOT = resolve(import.meta.dir, "../../..");

/** One runner call with its prompt replaced (adapter in runner.ts decides the prompt slot and which overrides apply). */
export const oneShot = (command: string[], prompt: string, opts: { model?: string; effort?: string; json?: boolean } = {}): string[] =>
  runnerFor(command).prompt(command, prompt, opts);
// Batch runs use a strong model at low effort where the runner accepts tier overrides.
export const BATCH = { model: "opus", effort: "low" };
// The runner authenticates itself (docs/agent-runner.md); ledger holds no credential.
export const workerCommand = (): string[] => localConfig(join(ROOT, "config/config.toml")).worker_command;

if (import.meta.main) {
  const prompt = await Bun.stdin.text();
  const p = Bun.spawn(oneShot(workerCommand(), prompt, BATCH), { cwd: ROOT, stdio: ["ignore", "inherit", "inherit"] });
  process.exit(await p.exited);
}
