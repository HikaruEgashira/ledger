// Worker's own todo list (Claude Code task tools), read from <CLAUDE_CONFIG_DIR>/tasks/<session_id>/*.json.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface Todo {
  id: string;
  subject: string;
  status: string;
  activeForm?: string;
}

/** Env that turns on the task tools in -p mode and pins the list to the session, so the board can find it. */
export const todoEnv = (sessionId: string) => ({ CLAUDE_CODE_ENABLE_TODO_TOOLS: "1", CLAUDE_CODE_TASK_LIST_ID: sessionId });

/** Config dir the worker runs with: CLAUDE_CONFIG_DIR= in worker_command wins over the server's own env. */
export function configDir(workerCommand: string[] = [], env = process.env): string {
  const a = workerCommand.find((x) => x.startsWith("CLAUDE_CONFIG_DIR="));
  return a ? a.slice("CLAUDE_CONFIG_DIR=".length) : env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
}

export function readTodos(dir: string, sessionId: string): Todo[] {
  const d = join(dir, "tasks", sessionId.replace(/[^a-zA-Z0-9_-]/g, "-"));
  if (!existsSync(d)) return [];
  const out: Todo[] = [];
  for (const f of readdirSync(d)) {
    if (!f.endsWith(".json") || f.startsWith(".")) continue;
    try {
      const t = JSON.parse(readFileSync(join(d, f), "utf8"));
      const subject = t.subject ?? t.content;
      if (typeof subject === "string") out.push({ id: String(t.id ?? f.slice(0, -5)), subject, status: String(t.status ?? "pending"), activeForm: t.activeForm });
    } catch {}
  }
  return out.sort((a, b) => Number(a.id) - Number(b.id) || a.id.localeCompare(b.id));
}
