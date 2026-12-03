// Per-agent GitHub API budget (gh-intel/hikaevi#1412). Every agent on this Mac (ledger workers, T3 delegates, any
// Claude session) shares one personal 5000/h REST limit; one agent looping on `gh` drained it for all of them. The gh
// wrapper (dotfiles ai-sandbox.nix) calls `gate` before each personal-token call: an agent gets PER_AGENT calls in any
// sliding hour, and past that it waits (or fails) alone while the others keep their share.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const HOUR = 3_600_000;
/** gh invocations one agent may make per sliding hour. 5000 / 500 leaves room for ~8 busy agents plus the reserve. */
export const PER_AGENT = 500;

export const stateDir = (env = process.env) => env.GH_BUDGET_DIR ?? join(homedir(), ".local/state/ledger/gh-budget");
const safe = (agent: string) => agent.replace(/[^\w.-]/g, "_").slice(0, 120);

/** Calls in the last hour, oldest first. */
export function window(lines: string, now: number): number[] {
  return lines
    .split("\n")
    .map(Number)
    .filter((t) => Number.isFinite(t) && t > now - HOUR && t <= now);
}

export type Gate = { ok: true; used: number } | { ok: false; used: number; waitMs: number };

/** Charge one call to `agent`, or say how long until its oldest call in the window ages out. */
export function gate(agent: string, now = Date.now(), limit = PER_AGENT, dir = stateDir()): Gate {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${safe(agent)}.log`);
  const calls = window(existsSync(file) ? readFileSync(file, "utf8") : "", now);
  if (calls.length >= limit) return { ok: false, used: calls.length, waitMs: calls[calls.length - limit] + HOUR - now };
  // Rewrite the pruned window now and then so a long-lived agent's file stays small; append otherwise.
  if (calls.length % 50 === 0) writeFileSync(file, [...calls, now].join("\n") + "\n");
  else appendFileSync(file, `${now}\n`);
  return { ok: true, used: calls.length + 1 };
}

const limitFrom = (env = process.env) => {
  const n = Number(env.GH_BUDGET_PER_AGENT);
  return Number.isInteger(n) && n > 0 ? n : PER_AGENT;
};

if (import.meta.main) {
  // gate <agent>: exit 0 = go; exit 75 = over budget, stdout = seconds to wait.
  const [cmd, agent] = process.argv.slice(2);
  if (cmd === "gate" && agent) {
    const g = gate(agent, Date.now(), limitFrom());
    if (g.ok) process.exit(0);
    const wait = Math.ceil(g.waitMs / 1000);
    try {
      const logs = join(resolve(import.meta.dir, "../.."), "logs");
      mkdirSync(logs, { recursive: true });
      appendFileSync(join(logs, "gh-budget.jsonl"), JSON.stringify({ event: "GH_BUDGET_EXCEEDED", agent, used: g.used, wait_s: wait, at: new Date().toISOString() }) + "\n");
    } catch {}
    console.log(wait);
    process.exit(75);
  }
  console.error("usage: gh-budget.ts gate <agent>");
  process.exit(2);
}
