#!/usr/bin/env bun
// Workers authenticate with the long-lived token from `claude setup-token`, kept as a line of the age-encrypted
// ~/.config/secrets/env.age (scripts/claude-auth.sh; stored by scripts/set-claude-token.sh).
// When it is missing, rejected or near its one-year expiry, the human's turn goes to GitHub (decide-gh notice) with the steps.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { dispatchClose, notice } from "./decide-gh.ts";
import { exec } from "./lib/util.ts";
import { homedir } from "node:os";

const ROOT = resolve(import.meta.dir, "../..");
const STATE = join(ROOT, "logs", "claude-token.json");
export const SECRETS = process.env.LEDGER_SECRETS_DIR || join(homedir(), ".config", "secrets");
export const KEY = "claude-token";
/** setup-token issues a token valid for about a year; warn this long before. */
export const LIFETIME_MS = 365 * 86_400_000;
export const WARN_MS = 30 * 86_400_000;
/** The same problem is announced again at most this often (each run of every job would otherwise dispatch). */
export const RENOTIFY_MS = 6 * 3_600_000;

export type Status = { status: "ok" | "missing" | "invalid" | "expiring"; expires_at?: string };

/** What env.age says about the token, without keeping its value: present, and the issue date set-claude-token.sh wrote. */
export function inspect(plain: string | null): { present: boolean; issued?: number } {
  if (plain === null) return { present: false };
  const lines = plain.split("\n");
  const present = lines.some((l) => /^CLAUDE_CODE_OAUTH_TOKEN=\S/.test(l));
  const d = lines.map((l) => /^CLAUDE_CODE_OAUTH_TOKEN_ISSUED_AT=(\d{4}-\d{2}-\d{2})/.exec(l)?.[1]).find(Boolean);
  return { present, issued: d ? Date.parse(`${d}T00:00:00Z`) : undefined };
}

export function judge(t: { present: boolean; issued?: number }, now = Date.now()): Status {
  if (!t.present) return { status: "missing" };
  if (t.issued === undefined) return { status: "ok" };
  const exp = t.issued + LIFETIME_MS;
  return { status: exp - now <= WARN_MS ? "expiring" : "ok", expires_at: new Date(exp).toISOString() };
}

const STEPS = [
  "Mac の ledger の checkout で次の 1 行を実行する。`claude setup-token` が走り、出た token を貼ると env.age の 1 行として保存する（既存の行は置き換える）。",
  "",
  "```sh",
  "scripts/set-claude-token.sh",
  "```",
  "",
  "入れた後は、次の worker の起動から使われる。ledger は対話ログインには戻らない。",
].join("\n");

export function message(s: Status): { title: string; body: string } {
  const why = {
    missing: `${SECRETS}/env.age に CLAUDE_CODE_OAUTH_TOKEN の行が無い。worker は起動せずに止まっている。`,
    invalid: "env.age の claude の token が拒否された（期限切れ・失効）。worker は認証に失敗している。",
    expiring: `env.age の claude の token の期限（約 1 年）が近い。期限: ${s.expires_at?.slice(0, 10)}。`,
    ok: "",
  }[s.status];
  return {
    title: `[ledger] claude の token を入れ直す（${s.status}）`,
    body: [`**決めること**: なし（本人の作業）`, "", `**状況**: ${why}`, "", `**推奨**: token を発行して env.age に入れる`, "", `**期限**: ${s.status === "expiring" ? s.expires_at?.slice(0, 10) : "今すぐ（worker が止まっている）"}`, "", STEPS].join("\n"),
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

/** Decrypt env.age in memory (Secure Enclave key, no prompt); the caller keeps only what inspect() returns. */
export function decrypt(): string | null {
  const r = exec(["age", "-d", "-i", join(SECRETS, "age-se.txt"), join(SECRETS, "env.age")], { timeoutMs: 30_000 });
  return r.code === 0 ? r.stdout : null;
}

if (import.meta.main) {
  const cmd = process.argv[2];
  if (cmd === "missing") console.log(report({ status: "missing" }));
  else if (cmd === "invalid") console.log(report({ status: "invalid" }));
  else if (cmd === "check") {
    const s = judge(inspect(decrypt()));
    console.log(`${s.status}\t${s.expires_at ?? "-"}\t${report(s)}`);
  } else {
    console.error("usage: claude-token.ts {check|missing|invalid}");
    process.exit(2);
  }
}
