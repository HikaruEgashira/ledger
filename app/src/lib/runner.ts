// Agent runner adapters: worker_command is the only runner port (docs/agent-runner.md). Every runner-specific detail
// (prompt slot, resume, session id, event stream, preflight) lives here; the rest of ledger speaks RunnerEvent only.

import { homedir } from "node:os";
import { join } from "node:path";
import { localConfig } from "./org.ts";

export interface RunnerEvent {
  /** Session this line belongs to. */
  session?: string;
  /** The runner announced its session (start of a run). */
  started?: boolean;
  /** A finished turn: success or the runner's own error text. */
  result?: { error: boolean; text: string };
  /** The agent's latest message text. */
  message?: string;
  /** Usage the runner reports for the finished turn. */
  usage?: { cost_usd?: number; turns?: number; model?: string };
  /** Provider usage limit hit; the text may name the reset. */
  rateLimit?: string;
}

export interface Runner {
  name: string;
  matches(argv: string[]): boolean;
  /** argv with the trailing prompt replaced; model/effort/json apply only where the runner accepts them. */
  prompt(argv: string[], prompt: string, opts?: { model?: string; effort?: string; json?: boolean }): string[];
  /** argv continuing `session` with `prompt`; `final` asks for one short answer with no further work (summaries). */
  resume(argv: string[], session: string, prompt: string, opts?: { final?: boolean }): string[];
  /** argv pinning a session id chosen by ledger, or null when the runner assigns its own (read it from the stream). */
  pin(argv: string[], session: string): string[] | null;
  /** argv that denies these tools to the agent, or null when the runner cannot enforce a deny list. */
  deny(argv: string[], tools: string[]): string[] | null;
  /** argv whose tool shell sees these variables too, for a runner that filters the environment it hands to commands. */
  shellEnv(argv: string[], vars: Record<string, string>): string[];
  parse(line: string): RunnerEvent | null;
  /** Whether tier overrides (model) take effect. */
  tiered: boolean;
  /** Command whose failure means the runner cannot start (e.g. logged out), or null. */
  preflight(argv: string[]): { cmd: string[]; ok: (out: string, code: number) => boolean } | null;
}

const json = (line: string): any => {
  if (!line.startsWith("{")) return null;
  try { return JSON.parse(line); } catch { return null; }
};
const RATE_RE = /429|rate.?limit|usage.?limit|too many requests/i;

/** Claude Code: `... -p <prompt>`, stream-json events, `--session-id` / `--resume`. */
export const claude: Runner = {
  name: "claude",
  matches: () => true,
  prompt(argv, prompt, opts = {}) {
    const out: string[] = [];
    const base = argv.slice(0, -2);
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
  },
  resume(argv, session, prompt, opts = {}) {
    const i = argv.lastIndexOf("-p");
    if (i < 0) return argv;
    if (!opts.final) return [...argv.slice(0, i), "--resume", session, "-p", prompt];
    const out: string[] = [], head = argv.slice(0, i);
    for (let k = 0; k < head.length; k++) {
      const a = head[k]!;
      if (a === "--output-format" || a === "--session-id") k++;
      else if (a !== "--verbose") out.push(a);
    }
    return [...out, "--resume", session, "--max-turns", "2", "--output-format", "json", "-p", prompt];
  },
  pin(argv, session) {
    const i = argv.lastIndexOf("-p");
    return i < 0 ? argv : [...argv.slice(0, i), "--session-id", session, ...argv.slice(i)];
  },
  deny(argv, tools) {
    const i = argv.lastIndexOf("-p");
    return i < 0 ? null : [...argv.slice(0, i), "--disallowedTools", ...tools, ...argv.slice(i)];
  },
  shellEnv: (argv) => argv,
  parse(line) {
    const o = json(line);
    if (!o) return null;
    const session = typeof o.session_id === "string" ? o.session_id : undefined;
    if (o.type === "system" && o.subtype === "init") return { session, started: true };
    if (o.type === "result") {
      const text = String(o.result ?? o.subtype ?? "");
      return {
        session, message: typeof o.result === "string" ? o.result : undefined,
        // Only a real CLI result says whether it failed; a bare echo of the word "result" is not a turn.
        result: typeof o.is_error === "boolean" ? { error: o.is_error, text: o.is_error ? text.slice(0, 200) : "" } : undefined,
        usage: { cost_usd: o.total_cost_usd ?? undefined, turns: o.num_turns ?? undefined, model: Object.keys(o.modelUsage ?? {}).join(",") || undefined },
        rateLimit: o.api_error_status === 429 ? text : undefined,
      };
    }
    if (o.type === "assistant") {
      const text = (o.message?.content ?? []).filter((c: any) => c?.type === "text").map((c: any) => c.text).join("\n");
      return text.trim() ? { session, message: text } : { session };
    }
    return session ? { session } : null;
  },
  tiered: true,
  preflight: () => null,
};

/** Codex's own app connectors (codex_apps: GitHub, Slack, Gmail, ...) act on the ChatGPT account, outside ledger's
 * credential path (gh via ghtkn, configured MCP servers): every Codex run disables them. */
const noApps = (base: string[]): string[] => {
  if (base.some((x, i) => x === "--disable" && base[i + 1] === "apps")) return base;
  const i = base.indexOf("exec");
  return [...base.slice(0, i + 1), "--disable", "apps", ...base.slice(i + 1)];
};

/** Custom permission profile Codex runs with, or null for a built-in one (":...") or none. */
export function codexProfile(path = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "config.toml")): string | null {
  try {
    const p = localConfig(path).default_permissions;
    return typeof p === "string" && /^[\w-]+$/.test(p) ? p : null;
  } catch {
    return null;
  }
}

/** Codex CLI: `codex exec --json ... <prompt>`, JSONL events, `exec resume <thread> <prompt>`; it assigns the thread id. */
export const codex: Runner = {
  name: "codex",
  matches: (argv) => argv.some((x) => /(?:^|\/)codex$/.test(x)) && argv.includes("exec"),
  prompt(argv, prompt, opts = {}) {
    const base = noApps(argv.slice(0, -1));
    if (opts.json && !base.includes("--json")) base.push("--json");
    return [...base, prompt];
  },
  resume(argv, session, prompt) {
    const base = noApps(argv.slice(0, -1));
    const r = base.lastIndexOf("resume");
    return [...base.slice(0, r < 0 ? base.length : r), "resume", session, prompt];
  },
  pin: () => null,
  deny: () => null,
  // shell_environment_policy.inherit = "core" drops ledger's variables, so the hand-off guard saw no worker (12/23: a second change request went out unchecked).
  shellEnv(argv, vars) {
    const i = argv.indexOf("exec") + 1;
    const set = Object.entries(vars).map(([k, v]) => `shell_environment_policy.set.${k}=${JSON.stringify(v)}`);
    // The macOS agent socket moves at every login, so a path written in Codex's own config goes stale; -c rejects a quoted key, a table merges.
    const profile = vars.SSH_AUTH_SOCK ? codexProfile() : null;
    if (profile) set.push(`permissions.${profile}.network.unix_sockets={${JSON.stringify(vars.SSH_AUTH_SOCK)}="allow"}`);
    return [...argv.slice(0, i), ...set.flatMap((s) => ["-c", s]), ...argv.slice(i)];
  },
  parse(line) {
    const o = json(line);
    if (!o) return null;
    const session = typeof o.thread_id === "string" ? o.thread_id : undefined;
    if (o.type === "thread.started") return { session, started: true };
    if (o.type === "turn.completed") return { session, result: { error: false, text: "" }, usage: { turns: 1 } };
    if (o.type === "turn.failed" || o.type === "error") {
      const text = String(o.error?.message ?? o.message ?? "Codex turn failed");
      return { session, result: { error: true, text: text.slice(0, 200) }, rateLimit: RATE_RE.test(JSON.stringify(o.error ?? o.message ?? "")) ? text : undefined };
    }
    if (o.type === "item.completed" && o.item?.type === "agent_message" && typeof o.item.text === "string") return { session, message: o.item.text };
    return session ? { session } : null;
  },
  tiered: false,
  preflight(argv) {
    const bin = argv.find((x) => /(?:^|\/)codex$/.test(x))!;
    // codex login status prints to stderr; it exposes login state but not remaining quota.
    return { cmd: [bin, "login", "status"], ok: (out, code) => code === 0 && /Logged in using\b/.test(out) };
  },
};

/** Specific runners first; Claude Code is the default port shape. */
export const RUNNERS: Runner[] = [codex, claude];
export const runnerFor = (argv: string[]): Runner => RUNNERS.find((r) => r.matches(argv))!;

/** A line of any known runner (logs mix runners across config changes); the default port shape is tried last. */
export const parseLine = (line: string): RunnerEvent | null => {
  for (const r of RUNNERS) { const e = r.parse(line); if (e) return e; }
  return null;
};

/** Events over a log shared by many workers. */
export function events(log: string): RunnerEvent[] {
  return log.split("\n").flatMap((line) => parseLine(line) ?? []);
}

/** MCP servers (lower case) that answered at least one call in a run's JSON log. */
export function mcpServersUsed(output: string): string[] {
  const asked = new Map<string, string>(), used = new Set<string>();
  for (const line of output.split("\n")) {
    if (!line.startsWith("{")) continue;
    let e: any;
    try { e = JSON.parse(line); } catch { continue; }
    if (e.type === "item.completed" && e.item?.type === "mcp_tool_call" && e.item.status === "completed" && !e.item.error && !(e.item.result?.isError ?? e.item.result?.is_error)) used.add(String(e.item.server).toLowerCase());
    for (const c of Array.isArray(e.message?.content) ? e.message.content : []) {
      const server = c.type === "tool_use" ? /^mcp__(.+?)__/.exec(c.name)?.[1] : undefined;
      if (server) asked.set(c.id, server.toLowerCase());
      if (c.type === "tool_result" && !c.is_error && asked.has(c.tool_use_id)) used.add(asked.get(c.tool_use_id)!);
    }
  }
  return [...used];
}
