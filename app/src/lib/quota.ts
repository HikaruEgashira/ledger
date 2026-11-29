// Claude subscription quota: check /api/oauth/usage before starting workers, so a worker never starts on an account that cannot run it.
import { readFileSync } from "node:fs";
import { exec } from "./util.ts";

/** Utilization (percent) at which an account is skipped. */
export const QUOTA_THRESHOLD = 95;
export const QUOTA_TTL_MS = 5 * 60_000;

/**
 * `name` labels the account. `cswap` runs workers as that claude-swap account (`cswap run <n> --`) and reads its usage from `cswap list --json`;
 * else `token_file` holds an OAuth token; with neither, the local Claude Code login (macOS keychain) is used.
 */
export type Account = { name: string; cswap?: number | string; token_file?: string };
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
    const r = exec(["security", "find-generic-password", "-s", "Claude Code-credentials", "-w"], { timeoutMs: 10_000 });
    return r.code === 0 ? (JSON.parse(r.stdout).claudeAiOauth?.accessToken ?? null) : null;
  } catch {
    return null;
  }
}

/** claude-swap's normalized usage (`pct`) -> the oauth shape judge() reads. */
export function cswapUsage(list: any, id: number | string): Usage | null {
  const a = (list?.accounts ?? []).find((x: any) => String(x.number) === String(id) || x.email === id || x.alias === id);
  if (!a?.usage) return null;
  const w = (x: any) => (x && typeof x.pct === "number" ? { utilization: x.pct, resets_at: x.resetsAt ?? null } : null);
  const out: Usage = { five_hour: w(a.usage.fiveHour), seven_day: w(a.usage.sevenDay) };
  for (const x of a.usage.scoped ?? []) out[`seven_day_${String(x.name).toLowerCase()}`] = w(x);
  return out;
}

const CSWAP = Bun.which("cswap") ?? `${process.env.HOME}/.local/bin/cswap`;
let cswapList: { at: number; list: any } | null = null;
function readCswap(now: number): any {
  if (cswapList && now - cswapList.at <= QUOTA_TTL_MS) return cswapList.list;
  const r = exec([CSWAP, "list", "--json"], { timeoutMs: 60_000 });
  let list = null;
  try {
    list = r.code === 0 ? JSON.parse(r.stdout) : null;
  } catch {}
  cswapList = { at: now, list };
  return list;
}

export function fetchUsage(account: Account, now = Date.now()): Usage | null {
  if (account.cswap != null) return cswapUsage(readCswap(now), account.cswap);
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
let turn = 0;

/**
 * First account under the threshold. An unreadable usage counts as usable: the post-hoc 429 pause still guards it.
 * `null` account means none can run now; `until` is the earliest reset among them.
 */
export function pickAccount(accounts: Account[], now = Date.now(), fetch: (a: Account, now: number) => Usage | null = fetchUsage): Pick {
  const reasons: string[] = [];
  let until = Infinity;
  const usable: Account[] = [];
  for (const a of accounts) {
    const key = a.cswap != null ? `cswap:${a.cswap}` : (a.token_file ?? `keychain:${a.name}`);
    let c = cache.get(key);
    if (!c || now - c.at > QUOTA_TTL_MS) cache.set(key, (c = { at: now, usage: fetch(a, now) }));
    const v = c.usage ? judge(c.usage) : { ok: true };
    if (v.ok) usable.push(a);
    else {
      reasons.push(`${a.name}: ${v.reason}`);
      until = Math.min(until, v.until ?? now + QUOTA_TTL_MS);
    }
  }
  // Rotate across every usable pool per worker start, so load spreads instead of draining the first one to the threshold.
  if (usable.length) {
    const a = usable[turn++ % usable.length]!;
    return { account: a, token: a.cswap == null && a.token_file ? (token(a) ?? undefined) : undefined };
  }
  return { account: null, reason: reasons.join("; "), until: Number.isFinite(until) ? until : now + QUOTA_TTL_MS };
}

export const clearQuotaCache = () => {
  cache.clear();
  cswapList = null;
  turn = 0;
};

/** Worker argv on `account`: a cswap account replaces the claude binary with `cswap run <n> --`, keeping its wrapper first on PATH. */
export function accountArgv(argv: string[], account: Account | null): { argv: string[]; path?: string } {
  if (account?.cswap == null) return { argv };
  const i = argv.findIndex((a) => /(^|\/)claude$/.test(a));
  if (i < 0) return { argv };
  const bin = argv[i]!;
  const dir = bin.includes("/") ? bin.slice(0, bin.lastIndexOf("/")) : undefined;
  return { argv: [...argv.slice(0, i), CSWAP, "run", String(account.cswap), "--", ...argv.slice(i + 1)], path: dir };
}
