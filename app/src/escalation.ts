#!/usr/bin/env bun
// What may reach the human: only cost over the monthly threshold, irreversible actions, policy,
// the user's own authentication and other people's property, and only after the existing plans were searched.
import * as store from "./lib/store.ts";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { STATE_ROOT } from "./lib/paths.ts";
import { parseArgs } from "node:util";
import { localConfig } from "./lib/org.ts";

export const LOG = join(STATE_ROOT, "escalations");
/** Security measures and other spend at or under this per month are carried out without asking (user decision, 2026-12). */
export const COST_THRESHOLD_USD = 100;
/** A plan search proves the check for this long; an older one is searched again. */
export const SEARCH_TTL_MS = 2 * 3_600_000;
/** Where the user's plans live (roadmap and plan issues): plan_owners in config/config.toml, else the configured org. */
export function planOwners(c = localConfig()): string[] {
  const v = Array.isArray(c.plan_owners) ? c.plan_owners.filter((x: unknown) => typeof x === "string" && x) : [];
  return v.length ? v : typeof c.org === "string" && c.org ? [c.org] : [];
}

export const KINDS = {
  cost: "費用",
  irreversible: "不可逆",
  policy: "方針",
  auth: "本人の認証",
  others: "他人の持ち物",
} as const;
export type Kind = keyof typeof KINDS;

export type Event =
  | { event: "search"; id: string; at: string; query: string; hits: { url: string; title: string; state: string }[] }
  | { event: "resolved"; id: string; at: string; ref: string; by: string }
  | { event: "dispatched"; id: string; at: string; ref: string; kind: Kind }
  | { event: "refused"; at: string; ref: string; why: string };

export function readLog(path = LOG): Event[] {
  return store.rows<Event>(path);
}
export function log(e: Event, path = LOG): void {
  store.append(path, e);
}

/** Hand-offs from a worker to the escalate runner (config worker_commands.escalate), one row per refused human dispatch. */
export const HANDOFFS = join(STATE_ROOT, "ai_escalations");
/** Only the escalate runner may reach the human: a worker on any other runner hands the question to it instead. */
export function handOff(ref: string, reason: string, env = process.env, cfg = localConfig(), path = HANDOFFS): void {
  if (env.LEDGER_JOB !== "1" || env.QUEUE_ESCALATED === "1" || !env.QUEUE_URL || !cfg.worker_commands?.escalate) return;
  store.append(path, { url: env.QUEUE_URL, ref, reason, at: new Date().toISOString() });
  throw new Error(HANDED_OFF);
}
const HANDED_OFF = "強いモデルに引き継いだ。人に上げず、ここで何も書かずに終了する。";
/** Refuse a write that would hold the item this run already handed off: a held item never starts the escalate runner. */
export function refuseAfterHandOff(ref: string, since: string, env = process.env, path = HANDOFFS): void {
  if (env.LEDGER_JOB !== "1" || env.QUEUE_ESCALATED === "1") return;
  if (store.rows<{ ref: string; at: string }>(path).some((h) => h.ref === ref && h.at >= since)) throw new Error(HANDED_OFF);
}

export interface Gate {
  kind?: string;
  monthlyUsd?: string;
  planSearch?: string;
}
/** Distinguish out-of-scope decisions from missing evidence for an in-scope dispatch. */
export function gate(ref: string, reason: string, g: Gate, events = readLog(), now = Date.now(), path = LOG): string {
  // A usage limit lifts by itself, so neither a stronger model nor the human can answer it; the failed exit is retried.
  if (g.kind === "auth" && /rate.?limit|レート制限/i.test(reason)) {
    log({ event: "refused", at: new Date(now).toISOString(), ref, why: "rate limit" }, path);
    throw new Error("API の制限は時間がたてば解ける。人に上げずにここで終了する。queue が後で再実行する。");
  }
  handOff(ref, reason);
  const refuse = (why: string, guidance = "不足や誤りを補って確認をやり直す。必要な承認を得るまで対象の操作は実行しない。"): never => {
    log({ event: "refused", at: new Date(now).toISOString(), ref, why }, path);
    throw new Error(`${why} ${guidance}`);
  };
  if (!g.kind || !Object.hasOwn(KINDS, g.kind)) {
    refuse(`--kind は ${Object.keys(KINDS).join("|")} のどれか。`,
      "該当する kind があればそれを付けてやり直す。不可逆な操作には irreversible を指定し、本人の承認を得る。どれにも当たらない可逆な判断は人に上げず、推奨案で進めて note に理由を 1 行残す。");
  }
  const kind = g.kind as Kind;
  const usd = Number(g.monthlyUsd);
  if (kind === "cost" && (!g.monthlyUsd?.trim() || !Number.isFinite(usd) || usd < 0)) {
    refuse("--kind cost には --monthly-usd <見積もり> が要る。");
  }
  const s = events.find((e) => e.event === "search" && e.id === g.planSearch) as Extract<Event, { event: "search" }> | undefined;
  if (!s) return refuse("既存の計画を確かめていない。先に `bun app/src/escalation.ts search <語>` を実行し、その id を --plan-search に渡す。");
  const age = now - Date.parse(s.at);
  if (!Number.isFinite(age) || age < 0) refuse("計画の検索日時が不正。検索し直す。");
  if (age > SEARCH_TTL_MS) refuse("計画の検索が古い。検索し直す。");
  if (kind === "cost" && usd <= COST_THRESHOLD_USD) {
    refuse(`月 ${usd} ドルは閾値 ${COST_THRESHOLD_USD} ドル以下。`, "費用だけが判断事項なら、人に上げず、推奨案で進めて note に理由を 1 行残す。不可逆な操作には本人の承認が要る。");
  }
  log({ event: "dispatched", id: s.id, at: new Date(now).toISOString(), ref, kind }, path);
  const cost = kind === "cost" ? ` 月 ${usd} ドル` : "";
  return `[${KINDS[kind]}${cost}] ${reason}`;
}

function search(query: string): Event & { event: "search" } {
  const hits = new Map<string, { url: string; title: string; state: string }>();
  const who = planOwners();
  if (!who.length) throw new Error("plan_owners (or org) must be set in config/config.toml");
  for (const owner of who) {
    const r = Bun.spawnSync(["gh", "search", "issues", query, "--owner", owner, "--limit", "20", "--json", "url,title,state"], { stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(`gh search issues --owner ${owner}: ${r.stderr.toString().trim()}`);
    for (const h of JSON.parse(r.stdout.toString() || "[]")) hits.set(h.url, h);
  }
  const e = { event: "search" as const, id: new Bun.CryptoHasher("sha1").update(query + Date.now()).digest("hex").slice(0, 10), at: new Date().toISOString(), query, hits: [...hits.values()] };
  log(e);
  return e;
}

export const week = (iso: string) => {
  const d = new Date(iso);
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
};
/** Per ISO week: questions that reached the human, and the share of plan checks the existing plans settled. */
export function stats(events = readLog()): Record<string, { dispatched: number; resolved_by_plan: number; refused: number; plan_ratio: number }> {
  const out: Record<string, { dispatched: number; resolved_by_plan: number; refused: number; plan_ratio: number }> = {};
  for (const e of events) {
    if (e.event === "search") continue;
    const w = (out[week(e.at)] ??= { dispatched: 0, resolved_by_plan: 0, refused: 0, plan_ratio: 0 });
    if (e.event === "dispatched") w.dispatched++;
    else if (e.event === "resolved") w.resolved_by_plan++;
    else w.refused++;
  }
  for (const w of Object.values(out)) w.plan_ratio = w.dispatched + w.resolved_by_plan ? w.resolved_by_plan / (w.dispatched + w.resolved_by_plan) : 0;
  return out;
}

if (import.meta.main) {
  const { values: v, positionals: p } = parseArgs({ allowPositionals: true, options: { by: { type: "string" } } });
  const [cmd, ...rest] = p;
  if (cmd === "search" && rest.length) {
    const e = search(rest.join(" "));
    console.log(`search\t${e.id}`);
    for (const h of e.hits) console.log(`${h.state}\t${h.url}\t${h.title}`);
    process.exit(0);
  }
  if (cmd === "resolved" && rest.length === 2 && v.by) {
    log({ event: "resolved", id: rest[0]!, ref: rest[1]!, by: v.by, at: new Date().toISOString() });
    console.log(`resolved\t${rest[1]}\t${v.by}`);
    process.exit(0);
  }
  if (cmd === "stats") {
    console.log(JSON.stringify(stats(), null, 1));
    process.exit(0);
  }
  console.error("usage: escalation.ts {search WORDS...|resolved SEARCH_ID REF --by PLAN_URL|stats}");
  process.exit(2);
}
