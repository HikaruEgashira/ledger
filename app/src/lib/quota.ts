// Claude subscription quota: check /api/oauth/usage before starting workers, so a worker never starts on an account that cannot run it.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { exec } from "./util.ts";

/** Utilization (percent) at which an account is skipped. */
export const QUOTA_THRESHOLD = 95;
export const QUOTA_TTL_MS = 5 * 60_000;

/**
 * `name` labels the account; `token_file` holds its OAuth token, or `token_keychain` names the macOS keychain item (service) holding it; `config_dir` runs workers with CLAUDE_CONFIG_DIR set to it (its own login).
 * Without either, the local Claude Code login (macOS keychain) is used.
 */
export type Account = { name: string; token_file?: string; token_keychain?: string; config_dir?: string };

export const expandHome = (p: string) => (p === "~" || p.startsWith("~/") ? homedir() + p.slice(1) : p);
/** Keychain item Claude Code keeps a CLAUDE_CONFIG_DIR login under. */
export const keychainService = (configDir?: string) =>
  configDir ? `Claude Code-credentials-${createHash("sha256").update(expandHome(configDir)).digest("hex").slice(0, 8)}` : "Claude Code-credentials";
type Window = { utilization?: number | null; resets_at?: string | null } | null | undefined;
export type Usage = Record<string, Window>;
export type Verdict = { ok: boolean; reason?: string; until?: number };

/** Every reported window must stay under the threshold; an exhausted one blocks until its reset. */
export function judge(usage: Usage, threshold = QUOTA_THRESHOLD): Verdict {
  let until = 0;
  const over: string[] = [];
  for (const [name, w] of Object.entries(usage)) {
    if (!w || typeof w !== "object" || typeof w.utilization !== "number") continue;
    if (w.utilization < threshold) continue;
    over.push(`${name} ${w.utilization}%`);
    until = Math.max(until, Date.parse(w.resets_at ?? "") || 0);
  }
  return over.length ? { ok: false, reason: over.join(", "), until: until || undefined } : { ok: true };
}

function token(account: Account): string | null {
  try {
    if (account.token_file) return readFileSync(account.token_file, "utf8").trim() || null;
    if (account.token_keychain) {
      const r = exec(["security", "find-generic-password", "-s", account.token_keychain, "-w"], { timeoutMs: 10_000 });
      return r.code === 0 ? r.stdout.trim() || null : null;
    }
    const r = exec(["security", "find-generic-password", "-s", keychainService(account.config_dir), "-w"], { timeoutMs: 10_000 });
    return r.code === 0 ? (JSON.parse(r.stdout).claudeAiOauth?.accessToken ?? null) : null;
  } catch {
    return null;
  }
}

export function fetchUsage(account: Account): Usage | null {
  const t = token(account);
  if (!t) return null;
  const r = exec(
    ["curl", "-fsS", "--max-time", "10", "https://api.anthropic.com/api/oauth/usage", "-H", `authorization: Bearer ${t}`, "-H", "anthropic-beta: oauth-2025-04-20"],
    { timeoutMs: 15_000 },
  );
  if (r.code !== 0) return null;
  try {
    return JSON.parse(r.stdout);
  } catch {
    return null;
  }
}

export type Pick = { account: Account | null; token?: string; reason?: string; until?: number };
const cache = new Map<string, { at: number; usage: Usage | null }>();

/**
 * First account under the threshold. An unreadable usage counts as usable: the post-hoc 429 pause still guards it.
 * `null` account means none can run now; `until` is the earliest reset among them.
 */
export function pickAccount(accounts: Account[], now = Date.now(), fetch = fetchUsage): Pick {
  // Without a fallback there is nothing to switch to: skip the usage check and rely on the post-hoc 429 pause.
  if (accounts.length === 1) {
    const a = accounts[0]!;
    return { account: a, token: a.token_file || a.token_keychain ? (token(a) ?? undefined) : undefined };
  }
  const reasons: string[] = [];
  let until = Infinity;
  for (const a of accounts) {
    const key = a.token_file ?? a.token_keychain ?? `keychain:${a.config_dir ?? a.name}`;
    let c = cache.get(key);
    if (!c || now - c.at > QUOTA_TTL_MS) cache.set(key, (c = { at: now, usage: fetch(a) }));
    const v = c.usage ? judge(c.usage) : { ok: true };
    if (v.ok) return { account: a, token: a.token_file || a.token_keychain ? (token(a) ?? undefined) : undefined };
    reasons.push(`${a.name}: ${v.reason}`);
    until = Math.min(until, v.until ?? now + QUOTA_TTL_MS);
  }
  return { account: null, reason: reasons.join("; "), until: Number.isFinite(until) ? until : now + QUOTA_TTL_MS };
}

export const clearQuotaCache = () => cache.clear();
