// Workers fail silently when the Claude login expires: detect it from worker results, alert locally, and DM once it recovers.
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** Consecutive auth-failed results before alerting; one failure can be a blip. */
export const AUTH_STREAK = 3;
const AUTH_ERROR = /Failed to authenticate|OAuth session expired|OAuth token has expired|Invalid API key|authentication_error/;
const TAIL_BYTES = 2_000_000;

export interface AuthState {
  /** First time the streak was seen; null while healthy. */
  expired_since: string | null;
  /** Last auth error text (CLI's own message only). */
  reason?: string;
  /** Outage window still to report by DM once workers can send again. */
  report?: { from: string; to: string };
}

/** Worker results newest last: is_error and the CLI's result text, nothing from the model's turns. */
export function results(log: string): { error: boolean; text: string }[] {
  const out: { error: boolean; text: string }[] = [];
  for (const line of log.split("\n")) {
    if (!line.includes('"type":"result"')) continue;
    try {
      const o = JSON.parse(line);
      if (o?.type === "result") out.push({ error: o.is_error === true, text: o.is_error ? String(o.result ?? "").slice(0, 200) : "" });
    } catch {}
  }
  return out;
}

/** "expired" when the last AUTH_STREAK results all failed on auth; "ok" once the newest result succeeds. */
export function judgeAuth(rs: { error: boolean; text: string }[]): { status: "expired" | "ok" | "unknown"; reason?: string } {
  const last = rs.at(-1);
  if (!last) return { status: "unknown" };
  if (!last.error) return { status: "ok" };
  const tail = rs.slice(-AUTH_STREAK);
  if (tail.length === AUTH_STREAK && tail.every((r) => r.error && AUTH_ERROR.test(r.text))) return { status: "expired", reason: last.text };
  return { status: "unknown" };
}

/** Next state and the side effects it calls for. */
export function step(prev: AuthState, j: ReturnType<typeof judgeAuth>, now: string): { state: AuthState; alert: boolean; dm: boolean } {
  if (j.status === "expired") return { state: { ...prev, expired_since: prev.expired_since ?? now, reason: j.reason }, alert: !prev.expired_since, dm: false };
  if (j.status === "ok" && prev.expired_since) return { state: { expired_since: null, report: { from: prev.expired_since, to: now } }, alert: false, dm: true };
  if (j.status === "ok" && prev.report) return { state: prev, alert: false, dm: true };
  return { state: prev, alert: false, dm: false };
}

function tail(path: string): string {
  if (!existsSync(path)) return "";
  const size = statSync(path).size;
  const start = Math.max(0, size - TAIL_BYTES);
  const buf = Buffer.alloc(size - start);
  const fd = openSync(path, "r");
  try {
    readSync(fd, buf, 0, buf.length, start);
  } finally {
    closeSync(fd);
  }
  return buf.toString("utf8");
}

export function readAuthState(path: string): AuthState {
  try {
    return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : { expired_since: null };
  } catch {
    return { expired_since: null };
  }
}

export interface AuthEffects {
  alert: (s: AuthState) => void;
  /** Returns true once the DM went out. */
  dm: (r: { from: string; to: string }) => boolean;
}
export function authTick(root: string, fx: AuthEffects, now = new Date().toISOString()): AuthState {
  const path = join(root, "logs", "auth-watch.json");
  const prev = readAuthState(path);
  let { state, alert, dm } = step(prev, judgeAuth(results(tail(join(root, "logs/review-poller/worker.log")))), now);
  if (alert) fx.alert(state);
  if (dm && state.report && fx.dm(state.report)) state = { ...state, report: undefined };
  if (JSON.stringify(state) !== JSON.stringify(prev)) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(state, null, 1));
  }
  return state;
}
