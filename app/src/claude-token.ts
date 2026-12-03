#!/usr/bin/env bun
// Workers authenticate with the long-lived token from `claude setup-token`, kept in the macOS Keychain (scripts/claude-auth.sh).
// When it is missing, rejected or near its one-year expiry, the human's turn goes to GitHub (decide-gh notice) with the steps.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { dispatchClose, notice } from "./decide-gh.ts";
import { exec } from "./lib/util.ts";

const ROOT = resolve(import.meta.dir, "../..");
const STATE = join(ROOT, "logs", "claude-token.json");
export const SERVICE = process.env.LEDGER_CLAUDE_KEYCHAIN_SERVICE || "ledger-claude-oauth";
export const KEY = "claude-token";
/** setup-token issues a token valid for about a year; warn this long before. */
export const LIFETIME_MS = 365 * 86_400_000;
export const WARN_MS = 30 * 86_400_000;
/** The same problem is announced again at most this often (each run of every job would otherwise dispatch). */
export const RENOTIFY_MS = 6 * 3_600_000;

export type Status = { status: "ok" | "missing" | "invalid" | "expiring"; expires_at?: string };

/** The Keychain item's last modification ("mdat" 20261203122312Z), i.e. when the current token was stored. */
export function storedAt(attrs: string): number | null {
  const m = /"mdat"<timedate>=\S*\s*"(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z/.exec(attrs);
  return m ? Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!) : null;
}

export function judge(attrs: string | null, now = Date.now()): Status {
  if (attrs === null) return { status: "missing" };
  const at = storedAt(attrs);
  if (at === null) return { status: "ok" };
  const exp = at + LIFETIME_MS;
  return { status: exp - now <= WARN_MS ? "expiring" : "ok", expires_at: new Date(exp).toISOString() };
}

const STEPS = [
  "Mac で次の 2 行を実行する（2 行目は対話で token を貼る）。",
  "",
  "```sh",
  "claude setup-token",
  'security add-generic-password -U -s ledger-claude-oauth -a "$USER" -w',
  "```",
  "",
  "入れた後は、次の worker の起動から使われる。ledger は対話ログインには戻らない。",
].join("\n");

export function message(s: Status): { title: string; body: string } {
  const why = {
    missing: `Keychain（service \`${SERVICE}\`）に claude の token が無い。worker は起動せずに止まっている。`,
    invalid: "Keychain の claude の token が拒否された（期限切れ・失効）。worker は認証に失敗している。",
    expiring: `Keychain の claude の token の期限（約 1 年）が近い。期限: ${s.expires_at?.slice(0, 10)}。`,
    ok: "",
  }[s.status];
  return {
    title: `[ledger] claude の token を入れ直す（${s.status}）`,
    body: [`**決めること**: なし（本人の作業）`, "", `**状況**: ${why}`, "", `**推奨**: token を発行して Keychain に入れる`, "", `**期限**: ${s.status === "expiring" ? s.expires_at?.slice(0, 10) : "今すぐ（worker が止まっている）"}`, "", STEPS].join("\n"),
  };
}

type Saved = { status: Status["status"]; at: string };
const read = (): Saved | null => {
  try {
    return existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : null;
  } catch {
    return null;
  }
};
const save = (s: Saved) => {
  mkdirSync(dirname(STATE), { recursive: true });
  writeFileSync(STATE, JSON.stringify(s));
};

/** Notify on a new problem (or the same one after RENOTIFY_MS); close the notice once the token is fine again. */
export function report(s: Status, now = Date.now()): "notified" | "closed" | "quiet" {
  const prev = read();
  if (s.status === "ok") {
    if (!prev || prev.status === "ok") return "quiet";
    dispatchClose(KEY, "token が入った。worker は token で動く。");
    save({ status: "ok", at: new Date(now).toISOString() });
    return "closed";
  }
  if (prev && prev.status === s.status && now - Date.parse(prev.at) < RENOTIFY_MS) return "quiet";
  const m = message(s);
  if (!notice(KEY, m.title, m.body)) return "quiet";
  save({ status: s.status, at: new Date(now).toISOString() });
  return "notified";
}

/** Keychain attributes only (no -w): the secret is never read here. */
export function keychainAttrs(): string | null {
  const r = exec(["security", "find-generic-password", "-s", SERVICE], { timeoutMs: 10_000 });
  return r.code === 0 ? r.stdout + r.stderr : null;
}

if (import.meta.main) {
  const cmd = process.argv[2];
  if (cmd === "missing") console.log(report({ status: "missing" }));
  else if (cmd === "invalid") console.log(report({ status: "invalid" }));
  else if (cmd === "check") {
    const s = judge(keychainAttrs());
    console.log(`${s.status}\t${s.expires_at ?? "-"}\t${report(s)}`);
  } else {
    console.error("usage: claude-token.ts {check|missing|invalid}");
    process.exit(2);
  }
}
