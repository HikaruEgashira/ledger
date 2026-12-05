#!/usr/bin/env bun
// Build a one-shot claude call from config worker_command, overriding model/effort; CLI reads the prompt from stdin.
import { join, resolve } from "node:path";
import { readFileSync } from "node:fs";
import { localConfig } from "./org.ts";

const ROOT = resolve(import.meta.dir, "../../..");
export function oneShot(command: string[], prompt: string, opts: { model?: string; effort?: string; json?: boolean } = {}): string[] {
  const out: string[] = [];
  const base = command.slice(0, -2);
  for (let i = 0; i < base.length; i++) {
    const a = base[i]!;
    if ((a === "--model" && opts.model) || (a === "--effort" && opts.effort)) i++;
    else if (a === "--output-format" && opts.json) i++;
    else if (!(a === "--verbose" && opts.json)) out.push(a);
  }
  if (opts.model) out.push("--model", opts.model);
  if (opts.effort) out.push("--effort", opts.effort);
  if (opts.json) out.push("--output-format", "json");
  return [...out, "-p", prompt];
}
// Daily batches (retro, auto-decide) use a strong model at low effort.
export const BATCH = { model: "opus", effort: "low" };
// The runner authenticates itself (docs/agent-runner.md); ledger holds no credential.
export const workerCommand = (): string[] => localConfig(join(ROOT, "config/config.toml")).worker_command;

// fallback_worker_command (a codex CLI) runs in place of worker_command until fallback_until, and while the primary
// runner is paused on its usage limit. ledger keeps building the primary dialect and translates it at the spawn site.
export const CODEX_RUNNER = join(ROOT, "app/src/lib/codex-runner.ts");
const pausedUntil = (root: string): number => {
  try {
    const t = Date.parse(JSON.parse(readFileSync(join(root, "logs/review-poller/rate-limit.json"), "utf8")).until ?? "");
    return Number.isFinite(t) ? t : 0;
  } catch {
    return 0;
  }
};
export function fallbackActive(config: Record<string, any>, now = Date.now(), root = ROOT): boolean {
  if (!Array.isArray(config.fallback_worker_command) || !config.fallback_worker_command.length) return false;
  const until = Date.parse(config.fallback_until ?? "");
  return (Number.isFinite(until) && now < until) || now < pausedUntil(root);
}

/** "/skill args" is a primary-runner slash command; the fallback reads the skill file instead. */
export function fallbackPrompt(prompt: string): string {
  const m = /^\/([a-z0-9-]+)(?:\s+([\s\S]*))?$/.exec(prompt);
  return m ? `Read skills/${m[1]}/SKILL.md and follow it. ${m[2] ?? ""}`.trim() : prompt;
}

/**
 * Primary-dialect argv -> codex-runner argv, or null when the run needs a primary-only feature
 * (--resume of a primary session, --disallowedTools sandboxing): those stay on the primary runner.
 */
export function toFallback(args: string[], fallback: string[], bun = process.execPath): string[] | null {
  const i = args.lastIndexOf("-p");
  if (i < 0 || args.includes("--resume") || args.includes("--disallowedTools")) return null;
  const val = (flag: string) => {
    const k = args.lastIndexOf(flag, i);
    return k >= 0 ? args[k + 1]! : "";
  };
  const json = val("--output-format") === "json" ? "json" : "stream";
  return [bun, CODEX_RUNNER, val("--session-id") || crypto.randomUUID(), val("--effort"), json, fallbackPrompt(args.slice(i + 1).join(" ")), ...fallback];
}

/** The argv to spawn now: the fallback translation when it is active and applicable, else args unchanged. */
export function runnerArgs(args: string[], config: Record<string, any> = localConfig(join(ROOT, "config/config.toml")), now = Date.now(), root = ROOT): string[] {
  return (fallbackActive(config, now, root) && toFallback(args, config.fallback_worker_command)) || args;
}

if (import.meta.main) {
  const prompt = await Bun.stdin.text();
  const p = Bun.spawn(runnerArgs(oneShot(workerCommand(), prompt, BATCH)), { cwd: ROOT, stdio: ["ignore", "inherit", "inherit"] });
  process.exit(await p.exited);
}
