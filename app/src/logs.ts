import type { Database } from "bun:sqlite";
import { queryLogs } from "./db.ts";
import { workerReadinessPath, type WorkerReadiness } from "./lib/token-sso.ts";
import { parseLine } from "./lib/runner.ts";
import { join } from "node:path";
import * as store from "./lib/store.ts";

import { extractLinks, setSources, type Level, type LogEntry } from "../webui/logfilter.ts";
import { sourceRules } from "./lib/sources.ts";

setSources(sourceRules());
export type { Level, LogEntry };

type LedgerRowLike = Record<string, any>;

const MAX_RETRIES = 3;
const ERROR_RE =
  /\b(error|failed|failure|traceback|exception|timeout|halted)\b|command not found|(?:ip|vpn)-guard:|deny network-outbound|HTTP 5\d\d|gh auth login/i;
const WARN_RE = /\bwarn(ing)?\b|CI_FAILED|retry/i;

export const SOURCES: Record<string, string> = {
  worker: "logs/review-poller/worker.log",
  poller: "logs/review-poller/poller.log",
  "poller.error": "logs/review-poller/poller.error.log",
  sync: "logs/review-request-sync.log",
  "sync.error": "logs/review-request-sync.error.log",
  direct: "logs/review-direct-sync.log",
  "direct.error": "logs/review-direct-sync.error.log",
  serve: "logs/reviewctl-serve.log",
  "serve.error": "logs/reviewctl-serve.error.log",
  "tiers.error": "logs/review-tiers.error.log",
};

export function classify(text: string): Level {
  if (/\bwarning:|CI_FAILED/.test(text)) return "warn";
  if (ERROR_RE.test(text)) return "error";
  if (WARN_RE.test(text)) return "warn";
  return "info";
}

function entry(source: string, msg: string, ts: string | null = null, level?: Level): LogEntry {
  return { source, level: level ?? classify(msg), ts, links: extractLinks(msg), msg };
}

// Worker stream-json is huge; keep only final results and tool outputs that look like failures.
export function parseWorker(lines: string[], fallback: (i: number) => string | null = () => null, started = new Map<string, string[]>()): LogEntry[] {
  const out: LogEntry[] = [];
  const lastMessage = new Map<string, string>();
  for (const [i, line] of lines.entries()) {
    let o: any;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    const ev = parseLine(line);
    const session = ev?.session ?? "";
    if (ev?.started) {
      const links = extractLinks(line);
      if (links.length) started.set(session, links);
      continue;
    }
    if (ev?.message !== undefined && !ev.result) { lastMessage.set(session, ev.message); continue; }
    if (ev?.result) {
      // A runner whose finished turn carries no text (Codex) said it in its last message.
      const msg = ev.result.error ? ev.result.text : ev.message ?? lastMessage.get(session) ?? "";
      const e = entry("worker", msg, o.timestamp ?? fallback(i), ev.result.error ? "error" : "info");
      e.links = [...new Set([...(started.get(session) ?? []), ...e.links])];
      out.push(e);
      continue;
    }
    if (o.type !== "user") continue;
    for (const c of o.message?.content ?? []) {
      if (c?.type !== "tool_result") continue;
      const text = typeof c.content === "string" ? c.content : JSON.stringify(c.content ?? "");
      const hit = text.match(/command not found[^\n]*|(?:ip|vpn)-guard:[^\n]*|deny network-outbound [^\s]+/);
      if (hit) {
        const e = entry("worker", hit[0], o.timestamp ?? fallback(i));
        e.links = started.get(session) ?? [];
        out.push(e);
      }
    }
  }
  return out;
}

/** Output of the commands workers ran, with the line's own time when the runner stamps one. */
export function commandOutputs(lines: string[]): { text: string; at?: string }[] {
  return lines.flatMap((line) => {
    let o: any;
    try {
      o = JSON.parse(line);
    } catch {
      return [];
    }
    const at = typeof o?.timestamp === "string" ? o.timestamp : undefined;
    if (o?.type === "item.completed" && o.item?.type === "command_execution") return [{ text: String(o.item.aggregated_output ?? ""), at }];
    if (o?.type !== "user" || !Array.isArray(o.message?.content)) return [];
    return o.message.content.filter((c: any) => c?.type === "tool_result").map((c: any) => ({
      text: typeof c.content === "string" ? c.content : (Array.isArray(c.content) ? c.content : []).map((x: any) => x?.text ?? "").join("\n"), at,
    }));
  });
}

export function parseLines(source: string, lines: string[], fallback: (i: number) => string | null = () => null): LogEntry[] {
  return lines.map((line, i) => {
    try {
      const o = JSON.parse(line);
      if (o && typeof o === "object") {
        const ts = o.observed_at ?? o.at ?? o.timestamp ?? fallback(i);
        const e = entry(source, line, ts);
        if (o.event && /FAILED|HALTED|ERROR/.test(o.event) && o.event !== "CI_FAILED") e.level = "error";
        return e;
      }
    } catch {}
    return entry(source, line, fallback(i));
  });
}

// Synthetic alerts: states that only show up as silence in the raw logs.
export function alerts(root: string, rows: readonly LedgerRowLike[], now = new Date().toISOString()): LogEntry[] {
  const out: LogEntry[] = [];
  const qp = join(root, "queue");
  const queue = store.map<any>(qp);
  for (const j of Object.values(queue))
    if (j.state === "exhausted")
      out.push({ source: "alert", level: "error", ts: j.finished_at ?? now, links: [j.url], msg: `queue retry exhausted (${j.attempts}/${MAX_RETRIES}); waiting for a new head or another worker to succeed` });
  const pause = store.doc<Record<string, any>>(join(root, "poller_rate_limit"), {});
  if (pause.reason === "write_token_saml_revoked" && Date.parse(pause.until) > Date.parse(now))
    out.push({ source: "alert", level: "error", ts: pause.at ?? now, links: [], msg: "write token lost SAML authorization; reviews paused until the write token is re-authorized" });
  if (String(pause.reason ?? "").startsWith("token_sso_revoked:") && Date.parse(pause.until) > Date.parse(now))
    out.push({ source: "alert", level: "error", ts: pause.at ?? now, links: [], msg: `ghtkn SSO revoked for ${pause.reason.split(":")[1]}; workers paused until re-authorized` });
  if (Date.parse(pause.until) > Date.parse(now) && !["write_token_saml_revoked", "provider_rate_limit"].includes(pause.reason) && !String(pause.reason ?? "").startsWith("token_sso_revoked:"))
    out.push({ source: "alert", level: "warn", ts: pause.at ?? now, links: [], msg: `workers paused (${pause.reason ?? "provider rate limit"}) until ${pause.until}` });
  for (const name of ["claude", "codex"]) {
    const p = store.doc<Record<string, any>>(join(root, `poller_rate_limit_${name}`), {});
    if (Date.parse(p.until) > Date.parse(now)) out.push({ source: "alert", level: "warn", ts: p.at ?? now, links: [], msg: `${name} jobs paused (${p.reason === "worker_config_failed" ? "configuration error" : "usage limit"}) until ${p.until}` });
  }
  const readiness = store.doc<WorkerReadiness | null>(workerReadinessPath(root), null);
  for (const { runner, ready } of Object.values(readiness?.runners ?? {}))
    if (!ready) out.push({ source: "alert", level: "error", ts: readiness?.checked_at ?? now, links: [], msg: `${runner} workers paused: runner preflight failed` });
  if (readiness && !readiness.ready) out.push({ source: "alert", level: "error", ts: readiness.checked_at ?? now, links: [], msg: `workers paused: ${(readiness.blockers ?? []).join("; ")}` });
  for (const r of rows)
    if (r.last_error)
      out.push({ source: "alert", level: r.status === "delivery_abandoned" || /delivery monitoring gave up/.test(r.last_error) ? "info" : "error", ts: r.last_error_at ?? r.last_synced_at ?? now, links: [r.url], msg: `ledger last_error: ${JSON.stringify(r.last_error)}` });
  return out;
}

export function readLogs(root: string, rows: readonly LedgerRowLike[], db: Database): LogEntry[] {
  return [...alerts(root, rows), ...queryLogs(db)];
}
