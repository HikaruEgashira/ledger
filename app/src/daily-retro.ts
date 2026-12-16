#!/usr/bin/env bun
// Aggregate one day of review-loop telemetry into logs/retro/<date>.json (stats only, no review artifacts).
import * as store from "./lib/store.ts";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const ROOT = resolve(import.meta.dir, "../..");
const ANSI = /\x1b\[[0-9;]*m|\\u001b\[[0-9;]*m/g;
const NOISE = /[0-9a-f]{40}|\d{2}:\d{2}:\d{2}\.\d+|\/pull\/\d+|\d+/g;

export const errorClass = (message: string): string =>
  [...message.replace(ANSI, "").replace(NOISE, "#")].slice(0, 160).join("");

class Counter {
  m = new Map<string, number>();
  add(k: string) {
    this.m.set(k, (this.m.get(k) ?? 0) + 1);
  }
  // Stable sort keeps first-seen order for ties, like collections.Counter.most_common.
  top(n?: number): Record<string, number> {
    return Object.fromEntries([...this.m].sort((a, b) => b[1] - a[1]).slice(0, n));
  }
}

function readFrom(path: string, offset: number): string {
  const size = statSync(path).size;
  const buf = Buffer.alloc(Math.max(0, size - offset));
  const fd = openSync(path, "r");
  try {
    readSync(fd, buf, 0, buf.length, offset);
  } finally {
    closeSync(fd);
  }
  return buf.toString("utf8");
}

/** Per kind/runner over the given runs: starts per item is the downstream rerun cost the runner's verdicts cause. */
export function runnerStats(runs: { event: string; url: string; kind?: string; provider?: string; exit_code?: number | null }[]) {
  const out: Record<string, { starts: number; items: number; starts_per_item: number; ok: number; exits: number }> = {};
  const items = new Map<string, Set<string>>();
  for (const r of runs) {
    const k = `${r.kind ?? "review"}/${r.provider ?? "unknown"}`;
    const s = (out[k] ??= { starts: 0, items: 0, starts_per_item: 0, ok: 0, exits: 0 });
    if (r.event === "start") (s.starts++, (items.get(k) ?? items.set(k, new Set()).get(k)!).add(r.url));
    else (s.exits++, (s.ok += r.exit_code === 0 ? 1 : 0));
  }
  for (const [k, s] of Object.entries(out)) {
    s.items = items.get(k)?.size ?? 0;
    s.starts_per_item = s.items ? Math.round((s.starts / s.items) * 10) / 10 : 0;
  }
  return out;
}

type Run = { event: string; at: string; url: string; kind?: string; provider?: string; session_id?: string; exit_code?: number | null; head?: string; updated?: string };
/** Alignment audit inputs: URLs started again and again (no_progress when every start saw the same inputs) and the sessions to read. */
export function audit(runs: Run[], loopAt = 3, sample = 40) {
  const byUrl = new Map<string, Run[]>();
  for (const r of runs) if (r.event === "start") (byUrl.get(r.url) ?? byUrl.set(r.url, []).get(r.url)!).push(r);
  const loops = [...byUrl].filter(([, s]) => s.length >= loopAt).map(([url, s]) => {
    const inputs = new Set(s.map((r) => `${r.head ?? ""}|${r.updated ?? ""}`)).size;
    return { url, kind: s[0]!.kind ?? "review", starts: s.length, inputs, no_progress: inputs === 1 };
  }).sort((a, b) => Number(b.no_progress) - Number(a.no_progress) || b.starts - a.starts);
  const exits = new Map(runs.filter((r) => r.event === "exit" && r.session_id).map((r) => [r.session_id!, r.exit_code ?? null]));
  const looped = new Set(loops.map((l) => l.url));
  const sessions = runs.filter((r) => r.event === "start" && r.session_id)
    .sort((a, b) => Number(looped.has(b.url)) - Number(looped.has(a.url)) || b.at.localeCompare(a.at))
    .slice(0, sample)
    .map((r) => ({ url: r.url, kind: r.kind ?? "review", provider: r.provider ?? "unknown", session_id: r.session_id!, exit_code: exits.get(r.session_id!) ?? null }));
  return { loops: loops.slice(0, 20), sessions };
}

const localDate = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

export function retro(root = ROOT, now = new Date()) {
  const log = join(root, "logs/reviewctl-serve.log");
  const statePath = join(root, "retro_state");
  const state = store.doc<{ offset: number; at?: number }>(statePath, { offset: 0 });
  const size = existsSync(log) ? statSync(log).size : 0;
  const offset = state.offset <= size ? state.offset : 0;
  const events = new Counter(), errors = new Counter(), perPr = new Counter();
  if (existsSync(log))
    for (const raw of readFrom(log, offset).split("\n")) {
      let event: any;
      try {
        event = JSON.parse(raw);
      } catch {
        continue;
      }
      if (!event || typeof event !== "object" || Array.isArray(event) || !("event" in event)) continue;
      events.add(event.event);
      if (event.url) perPr.add(event.url);
      if (event.error) errors.add(`${event.event}: ${errorClass(event.error)}`);
    }
  const statuses = new Counter(), lastErrors = new Counter();
  for (const row of store.rows(join(root, "pull_requests"))) {
    statuses.add(row.status);
    if (row.last_error) lastErrors.add(errorClass(row.last_error));
  }
  const today = localDate(now);
  // One retro per batch of worker runs: key by the minute and judge runners on the runs since the previous retro.
  const key = `${today} ${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
  const since = state.at ?? now.getTime() - 86_400_000;
  const recent = store.rows<Run>(join(root, "runs")).filter((r) => Date.parse(r.at) > since);
  const summary = {
    date: today,
    events: events.top(),
    event_errors: errors.top(20),
    noisiest_prs: perPr.top(10),
    ledger_status: statuses.top(),
    ledger_last_errors: lastErrors.top(20),
    runners: runnerStats(recent),
    audit: audit(recent),
  };
  store.updateMap(join(root, "retro_summaries"), (m) => ({ ...m, [key]: summary }));
  store.setDoc(statePath, { offset: size, at: now.getTime() });
  return summary;
}

if (import.meta.main) console.log(JSON.stringify(retro(), null, 2));
