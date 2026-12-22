#!/usr/bin/env bun
// Build one configured runner call from config worker_commands.<kind>, falling back to worker_command.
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
/** Runner argv for one kind of work: [worker_commands] overrides per kind, worker_command covers the rest. */
export const commandFor = (cfg: Record<string, any>, kind: string): string[] => cfg.worker_commands?.[kind] ?? cfg.worker_command ?? [];
/** Every distinct runner argv the config can start, for preflight. */
export const allCommands = (cfg: Record<string, any>): string[][] => {
  const seen = new Map<string, string[]>();
  for (const c of [cfg.worker_command, ...Object.values(cfg.worker_commands ?? {})] as string[][]) if (c?.length) seen.set(JSON.stringify(c), c);
  return [...seen.values()];
};
/** A runner can have multiple model configurations sharing one login probe. */
export type RunnerChecks = Record<string, { runner: string; ready: boolean }>;
export async function probeRunners(cfg: Record<string, any>, exec: (cmd: string[]) => Promise<{ code: number; out: string }>): Promise<RunnerChecks> {
  const checks: RunnerChecks = {};
  for (const command of allCommands(cfg)) {
    const runner = runnerFor(command), check = runner.preflight(command);
    if (!check) continue;
    const key = JSON.stringify(check.cmd);
    if (checks[key]) continue;
    const status: RunnerChecks[string] = { runner: runner.name, ready: false };
    checks[key] = status;
    try {
      const { out, code } = await exec(check.cmd);
      status.ready = check.ok(out, code);
    } catch {
      // A missing executable or failed spawn holds this runner until the next probe.
    }
  }
  return checks;
}
export const workerCommand = (kind = "retro"): string[] => commandFor(localConfig(join(ROOT, "config/config.toml")), kind);

if (import.meta.main) {
  const prompt = await Bun.stdin.text();
  const p = Bun.spawn(oneShot(workerCommand(), prompt, BATCH), { cwd: ROOT, stdio: ["ignore", "inherit", "inherit"] });
  process.exit(await p.exited);
}
