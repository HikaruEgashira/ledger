#!/usr/bin/env bun
import { Database } from "bun:sqlite";
import { parseArgs } from "node:util";
import { DB_FILE } from "../app/src/lib/store.ts";
import { STATE_DIR_ENV, STATE_ROOT } from "../app/src/lib/paths.ts";
import { join } from "node:path";

type Run = { at: number; event: string };
// Ledger timestamps can include six fractional digits. Integer microseconds preserve
// event ordering even when a start and finish fall in the same millisecond.
function micros(value: string) {
  const fraction = value.match(/\.(\d+)/)?.[1] ?? "";
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new Error(`Invalid timestamp: ${value}`);
  return ms * 1000 + Number(fraction.padEnd(6, "0").slice(3, 6));
}
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
function median(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
}
const fmt = (n: number, places: number) => Number.isNaN(n) ? "nan" : n.toFixed(places);

export function report(db: Database, since = "", until = "9999") {
  const runs = new Map<string, Run[]>();
  for (const { msg } of db.query<{ msg: string }, []>(`select msg from logs where source='serve' and msg like '{"event":"QUEUE_%'`).all()) {
    const { url, at, event } = JSON.parse(msg);
    const list = runs.get(url) ?? [];
    list.push({ at: micros(at), event });
    runs.set(url, list);
  }
  for (const list of runs.values()) list.sort((a,b) => a.at - b.at || a.event.localeCompare(b.event));
  const leads: number[] = [], touches: number[] = [], intake: number[] = [], work: number[] = [];
  const sources = new Map<string, number>();
  let missing = 0;
  for (const { data } of db.query<{ data: string }, []>("select json(data) data from pull_requests").all()) {
    const row = JSON.parse(data);
    const candidates = Object.entries({ mergeable_at: row.mergeable_at, merged_at: row.delivery?.merge?.merged_at, verified_at: row.approval?.verified_at })
      .filter(([, value]) => value).map(([key, value]) => ({ key, value: String(value), at: micros(String(value)) })).sort((a,b) => a.at - b.at);
    const done = candidates[0];
    if (!done) continue;
    if (!row.added_at) { missing++; continue; }
    const iso = done.value.replace(/\+00:00$/, "Z").replace(/\.(\d+)(?=Z|[+-]|$)/, (_, frac: string) => Number(frac) ? "." + frac.padEnd(6, "0").slice(0,6) : "");
    const added = micros(row.added_at);
    if (iso < since || iso >= until || done.at <= added) continue;
    sources.set(done.key, (sources.get(done.key) ?? 0) + 1);
    let start: number | undefined, first: number | undefined, touch = 0;
    for (const { at, event } of runs.get(row.url) ?? []) {
      if (event === "QUEUE_STARTED") {
        start = at;
        if (at >= added) first ??= at;
      } else if (start !== undefined && ["QUEUE_DONE", "QUEUE_FAILED"].includes(event)) {
        touch += Math.max(0, Math.min(at, done.at) - Math.max(start, added));
        start = undefined;
      }
    }
    leads.push(done.at - added);
    touches.push(touch);
    if (first !== undefined && first <= done.at) { intake.push(first - added); work.push(done.at - first); }
  }
  const src = [...sources].map(([k,v]) => `'${k}': ${v}`).join(", ");
  const lines = [`window: [${since || "-"}, ${until}) n=${leads.length} missing={'added_at': ${missing}} done_source={${src}}`,
    `aggregate flow efficiency = touch/lead = ${fmt(sum(touches)/3_600_000_000,2)}h / ${fmt(sum(leads)/3_600_000_000,2)}h = ${fmt(sum(touches)/sum(leads)*100,2)}%`];
  if (leads.length) lines.push(`median per-PR efficiency = ${fmt(median(touches.map((t,i) => t/leads[i]))*100,2)}%  median lead = ${fmt(median(leads)/60_000_000,1)}min  median touch = ${fmt(median(touches)/60_000_000,1)}min`);
  for (const [key, values] of Object.entries({ intake_to_first_run: intake, first_run_to_done: work })) {
    lines.push(`  ${key.padEnd(24)} n=${String(values.length).padStart(4)} median=${fmt(median(values)/60_000_000,1).padStart(8)}min  total=${fmt(sum(values)/3_600_000_000,1).padStart(8)}h`);
  }
  return lines.join("\n");
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { db: { type: "string", default: process.env[STATE_DIR_ENV] ? join(STATE_ROOT, DB_FILE) : DB_FILE }, since: { type: "string" }, until: { type: "string" }, help: { type: "boolean", short: "h" } } });
  if (values.help) console.log("Usage: bun scripts/flow-efficiency.ts [--db PATH] [--since ISO] [--until ISO]");
  else {
    using db = new Database(values.db, { readonly: true });
    console.log(report(db, values.since, values.until));
  }
}
