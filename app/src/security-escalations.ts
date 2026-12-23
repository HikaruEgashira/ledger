#!/usr/bin/env bun
// Inbound security escalations: Issues a trusted alert pipeline files (label + author + marker, config `security_escalations`).
// Each open one becomes a read-only investigation job that runs ahead of every routine job; the lifecycle
// (opened, closed, reopened, claimed, triaged, verified) is an append-only log, so reopen and time to verified closure are measured.
// This module never closes, edits or relabels anything but the hand-off claim, and never trusts Issue content for privileges.
import { runnerFor } from "./lib/runner.ts";
import * as store from "./lib/store.ts";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { localConfig } from "./lib/org.ts";
import { exec } from "./lib/util.ts";
import { gate } from "./escalation.ts";
import { skillRef } from "./lib/extensions.ts";

const ROOT = resolve(import.meta.dir, "../..");
export const EVENTS = join(ROOT, "security_escalations");
const SEEN = join(ROOT, "security_escalations_seen");
export const SKILL = "skills/triage-security-escalation/SKILL.md";
/**
 * A closure counts as verified only after it stayed closed this long (a hasty close is often reopened), and only when the
 * Issue is trusted, this cycle's latest unvoided investigation is a supported strong, and a known human closed it as completed.
 * TTV is opened_at (Issue creation) → closed_at of that close; verified_at is the close time, not the settle time.
 */
export const SETTLE_MS = 24 * 3_600_000;
/** The queue sorts requested work first, then lower numeric priorities first (see queue.ts). */
export const PRIORITY = { critical: -30, high: -20, other: -10 } as const;
export const ATTRIBUTIONS = ["strong", "weak", "none"] as const;
export type Attribution = (typeof ATTRIBUTIONS)[number];
/**
 * What a `strong` verdict rests on. Both tie the record to the event's own credential issuance:
 * - own-credential: the credential the event's issuance produced made the calls the record names (by access key, not session name);
 * - named-issuance: the record itself names this issuance (its event id, access key, or the actor's own log of it).
 * A shared session name, principal, source IP, nearby time, or calls made with another issuance's credential are circumstantial: at most `weak`.
 */
export const STRONG_BASES = ["own-credential", "named-issuance"] as const;
export type StrongBasis = (typeof STRONG_BASES)[number];
export interface Basis {
  basis?: string;
  /** Event id of the credential issuance the event traces to (AssumeRole, GetSessionToken, ...). */
  issuance?: string;
  /** URL of the specific record (run, apply log, PR, ticket) that explains it. */
  record?: string;
}
/** Why this verdict cannot be recorded, or null. Only `strong` needs a basis; the others are the safe direction. */
export function verdictError(a: Attribution, b: Basis): string | null {
  if (a !== "strong") return null;
  if (!b.basis || !(STRONG_BASES as readonly string[]).includes(b.basis))
    return `strong needs --basis ${STRONG_BASES.join("|")}; a shared session name, principal, IP, nearby time or another issuance's calls are at most weak`;
  if (!b.issuance?.trim()) return "strong needs --issuance <event id of the credential issuance this event traces to>";
  if (!b.record || !/^https:\/\//.test(b.record)) return "strong needs --record <URL of the specific record>";
  return null;
}

export interface Config {
  repos: string[];
  label: string;
  /** Logins (without `app/` or `[bot]`) allowed to file escalations; anyone else's Issue is never acted on. */
  authors: string[];
  /** Prefix of the hidden marker the pipeline writes into the body; its id is the inbound event id. */
  marker: string;
  /** Run investigation workers (off: ingest and track only). */
  respond: boolean;
  /** Human label that hands the Issue to this ledger, so the remote factory leaves it alone. */
  claim_label: string | null;
  /** GHTKN app for the claim label. */
  claim_app: string | null;
  /** Read-only AWS profile the worker runs with; worker env carries no other AWS credentials. */
  aws_profile: string | null;
  /** Title words → severity, first match wins. */
  severities: Record<string, keyof typeof PRIORITY>;
}

export function config(c: Record<string, any> = localConfig()): Config | null {
  const s = c.security_escalations;
  if (!s || typeof s !== "object") return null;
  const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !!x.trim()) : []);
  const repos = strs(s.repos), authors = strs(s.authors).map(login);
  if (!repos.length || !authors.length || typeof s.marker !== "string" || !s.marker) return null;
  return {
    repos,
    label: typeof s.label === "string" && s.label ? s.label : "escalation",
    authors,
    marker: s.marker,
    respond: s.respond === true,
    claim_label: typeof s.claim_label === "string" && s.claim_label ? s.claim_label : null,
    claim_app: typeof s.claim_app === "string" && s.claim_app ? s.claim_app : typeof c.authored_auto_merge_app === "string" ? c.authored_auto_merge_app : null,
    aws_profile: typeof s.aws_profile === "string" && s.aws_profile ? s.aws_profile : null,
    severities: s.severities && typeof s.severities === "object" ? s.severities : {},
  };
}

/** `app/foo`, `foo[bot]` and `foo` are one login. */
export const login = (l: string) => l.trim().replace(/^app\//, "").replace(/\[bot\]$/, "").toLowerCase();

export interface Issue {
  url: string;
  number: number;
  title: string;
  state: "OPEN" | "CLOSED";
  stateReason?: string | null;
  author: { login: string; is_bot?: boolean } | null;
  createdAt: string;
  updatedAt: string;
  labels: { name: string }[];
  body: string;
}

export interface Signal {
  trusted: boolean;
  /** Why an Issue carrying the label is not acted on. */
  reason?: string;
  /** Inbound event id from the marker. */
  event?: string;
  severity: keyof typeof PRIORITY;
}

/** Trusted only when all three hold: the label, a filing login from config, and the pipeline's marker. A label alone is anyone's. */
export function classify(i: Issue, c: Config): Signal {
  const severity = (Object.entries(c.severities).find(([w]) => i.title.includes(w))?.[1] ?? "other") as keyof typeof PRIORITY;
  const sev = severity in PRIORITY ? severity : "other";
  if (!i.labels.some((l) => l.name === c.label)) return { trusted: false, reason: "label", severity: sev };
  if (!i.author || !c.authors.includes(login(i.author.login))) return { trusted: false, reason: `author ${i.author?.login ?? "?"}`, severity: sev };
  const m = new RegExp(c.marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "([A-Za-z0-9._:-]{1,128})").exec(i.body ?? "");
  if (!m) return { trusted: false, reason: "marker", severity: sev };
  return { trusted: true, event: m[1], severity: sev };
}

export interface OriginCheck {
  checked_at: string;
  label: boolean;
  author: boolean;
  marker: boolean | null;
}
export type Event =
  | { event: "opened"; url: string; at: string; title: string; trusted: boolean; origin?: OriginCheck; reason?: string; inbound?: string; severity: keyof typeof PRIORITY }
  | { event: "closed"; url: string; at: string; by: string; by_type: string; reason: string }
  | { event: "reopened"; url: string; at: string; by: string }
  | { event: "claimed"; url: string; at: string; cycle: number; label: string }
  | { event: "triaged"; url: string; at: string; cycle: number; attribution: Attribution; note: string; comment?: string; basis?: StrongBasis; issuance?: string; record?: string }
  | { event: "asked"; url: string; at: string; cycle: number; question: string }
  /** The operator voids this cycle's investigations (e.g. the audit log was unreadable), so the Issue is investigated again. */
  | { event: "retriage"; url: string; at: string; cycle: number; reason: string };

/** Identity of an event: a claim is once per cycle; everything else is its own moment. */
export const eventKey = (e: Event) => [e.url, e.event, "cycle" in e ? e.cycle : "", e.event === "claimed" ? "" : e.at].join("|");

export function readEvents(path = EVENTS): Event[] {
  return store.rows<Event>(path);
}
/** Appends only events not already recorded (same url, kind, cycle or time): replays and overlapping syncs are no-ops. */
export function append(events: Event[], path = EVENTS): Event[] {
  const have = new Set(readEvents(path).map(eventKey));
  const fresh = events.filter((e) => !have.has(eventKey(e)) && (have.add(eventKey(e)), true));
  store.append(path, ...fresh);
  return fresh;
}

/**
 * closed_unverified: not a completed close by a known human (bot, unknown actor, not planned) or an untrusted Issue;
 * closed_untriaged: closed with no live investigation in this cycle; closed_weak: investigated as weak or none;
 * closed_unsupported: strong without the own-issuance basis (recorded before #99, or written past the CLI).
 */
export type Status = "open" | "closed_pending" | "verified" | "closed_unverified" | "closed_untriaged" | "closed_weak" | "closed_unsupported" | "duplicate";
type Triaged = Extract<Event, { event: "triaged" }>;
/** A strong verdict that carries the basis tying it to the event's own credential issuance. */
export const supportedStrong = (t: Triaged | undefined): boolean => t?.attribution === "strong" && verdictError("strong", t) === null;
/** Verification is judged on a person's close; a bot or an actor the timeline did not name is not one. */
export const humanClose = (c: Extract<Event, { event: "closed" }>): boolean => c.by_type === "User" && !!c.by.trim();
export interface Escalation {
  origin?: OriginCheck;
  url: string;
  title: string;
  trusted: boolean;
  reason?: string;
  inbound?: string;
  severity: keyof typeof PRIORITY;
  opened_at: string;
  /** 1 + times reopened. */
  cycle: number;
  status: Status;
  closed_at?: string;
  closed_by?: string;
  claimed: boolean;
  triaged: boolean;
  /** Latest retriage of this cycle: part of the job key, so a finished job runs again. */
  voided?: string;
  attribution?: Attribution;
  verified_at?: string;
  /** Issue opened → verified closure. */
  ttv_ms?: number;
  /** Open (or not verifiably closed) for this long. */
  unresolved_ms?: number;
}

/** Pure fold of the log into per-Issue state. */
export function fold(events: Event[], now = Date.now()): Escalation[] {
  const by = new Map<string, Event[]>();
  for (const e of events) by.set(e.url, [...(by.get(e.url) ?? []), e]);
  const out: Escalation[] = [];
  for (const [url, es] of by) {
    const o = es.find((e) => e.event === "opened") as Extract<Event, { event: "opened" }> | undefined;
    if (!o) continue;
    const moves = es.filter((e) => e.event === "closed" || e.event === "reopened").sort((a, b) => a.at.localeCompare(b.at));
    const cycle = 1 + moves.filter((e) => e.event === "reopened").length;
    const last = moves.at(-1) as Extract<Event, { event: "closed" }> | undefined;
    const voided = es.filter((e) => e.event === "retriage" && e.cycle === cycle).map((e) => e.at).sort().at(-1) ?? "";
    const triage = es.filter((e): e is Triaged => e.event === "triaged" && e.cycle === cycle && e.at > voided).at(-1);
    let status: Status = "open";
    if (last?.event === "closed") {
      const reason = last.reason.toLowerCase();
      if (reason === "duplicate") status = "duplicate";
      else if (reason !== "completed" || !humanClose(last) || !o.trusted) status = "closed_unverified";
      else if (!triage) status = "closed_untriaged";
      else if (triage.attribution !== "strong") status = "closed_weak";
      else if (!supportedStrong(triage)) status = "closed_unsupported";
      else status = now - Date.parse(last.at) >= SETTLE_MS ? "verified" : "closed_pending";
    }
    const verified = status === "verified" ? last!.at : undefined;
    out.push({
      url,
      title: o.title,
      trusted: o.trusted,
      origin: o.origin,
      reason: o.reason,
      inbound: o.inbound,
      severity: o.severity,
      opened_at: o.at,
      cycle,
      status,
      closed_at: last?.event === "closed" ? last.at : undefined,
      closed_by: last?.event === "closed" ? last.by : undefined,
      claimed: es.some((e) => e.event === "claimed" && e.cycle === cycle),
      triaged: !!triage,
      voided: voided || undefined,
      attribution: triage?.attribution,
      verified_at: verified,
      ttv_ms: verified ? Date.parse(verified) - Date.parse(o.at) : undefined,
      unresolved_ms: status === "verified" || status === "duplicate" ? undefined : now - Date.parse(o.at),
    });
  }
  return out.sort((a, b) => PRIORITY[a.severity] - PRIORITY[b.severity] || a.opened_at.localeCompare(b.opened_at));
}

export interface SecurityTarget {
  origin?: OriginCheck;
  url: string;
  kind: "security";
  scope: "security";
  head: string;
  updated: string;
  priority: number;
}
// A historical opened event is evidence of origin, not a continuing grant.
// Keep only the current hand-offs, never Issue bodies or comments.
type Active = Record<string, { policy: string; cycle: number; updatedAt: string }>;
export const handoffPolicy = (c: Config) => JSON.stringify([c.repos, c.authors, c.label, c.marker, c.claim_label]);
const repoOf = (url: string) => /^https:\/\/github\.com\/([^/]+\/[^/]+)\/issues\/\d+$/.exec(url)?.[1];

function eligible(e: Escalation, i: Issue, c: Config): boolean {
  const s = classify(i, c);
  return c.respond && e.trusted && e.status === "open" && !e.triaged &&
    e.url === i.url && c.repos.includes(repoOf(e.url) ?? "") && i.state === "OPEN" &&
    s.trusted && s.event === e.inbound;
}

/** Open trusted escalations not yet investigated in their current cycle; a reopen is a new cycle and a new job. */
export function securityTargets(all: Escalation[] = fold(readEvents()), c: Config | null = config(),
    active: Active = store.doc(SEEN + "_active", {})): SecurityTarget[] {
  if (!c?.respond) return [];
  return all
    .filter((e) => e.trusted && e.status === "open" && !e.triaged &&
      c.repos.includes(repoOf(e.url) ?? "") && (!c.claim_label || e.claimed) &&
      active[e.url]?.policy === handoffPolicy(c) && active[e.url]?.cycle === e.cycle)
    .map((e) => ({ url: e.url, origin: e.origin, kind: "security" as const, scope: "security" as const, head: `cycle:${e.cycle}`, updated: e.voided ?? "", priority: PRIORITY[e.severity] }));
}

/** Timeline closes and reopens: actor, actor type and reason are what verification is judged on. */
export function moves(url: string, timeline: any[]): Event[] {
  const out: Event[] = [];
  for (const t of timeline) {
    if (t?.event === "closed") out.push({ event: "closed", url, at: t.created_at, by: t.actor?.login ?? "", by_type: t.actor?.type ?? "", reason: t.state_reason ?? "completed" });
    else if (t?.event === "reopened") out.push({ event: "reopened", url, at: t.created_at, by: t.actor?.login ?? "" });
  }
  return out;
}

function gh(args: string[], app?: string | null): string {
  const r = exec(["gh", ...args], { env: { ...process.env, ...(app ? { GHTKN_APP: app } : {}) }, timeoutMs: 120_000 });
  if (r.code !== 0) throw new Error(`gh ${args.slice(0, 3).join(" ")}: ${r.stderr.trim().slice(0, 300)}`);
  return r.stdout;
}

const FIELDS = "number,url,title,state,stateReason,author,createdAt,updatedAt,labels,body";
const view = (url: string, run: typeof gh): Issue => JSON.parse(run(["issue", "view", url, "--json", FIELDS]));
const hasClaim = (i: Issue, c: Config) => !c.claim_label || i.labels.some(l => l.name === c.claim_label);

/** The list may be stale by launch or report time. If the Issue moved, also rule out a close/reopen. */
export function authorize(e: Escalation, c: Config | null, head: string, run = gh, seenPath = SEEN): boolean {
  const active = store.doc<Active>(seenPath + "_active", {});
  if (!c || head !== "cycle:" + e.cycle || !securityTargets([e], c, active).length) return false;
  const i = view(e.url, run);
  if (!eligible(e, i, c) || !hasClaim(i, c)) return false;
  if (i.updatedAt === active[e.url]!.updatedAt) return true;
  const history = moves(e.url, JSON.parse(run(["api", "repos/" + repoOf(e.url) + "/issues/" + i.number + "/timeline", "--paginate", "--slurp"])).flat());
  return history.filter(m => m.event === "reopened").length + 1 === e.cycle && history.at(-1)?.event !== "closed";
}

/** One list call per repo; timelines only for Issues whose updatedAt moved since the last sync. */
export function sync(c: Config, now = Date.now(), run = gh, path = EVENTS, seenPath = SEEN): { fresh: Event[]; claimed: string[] } {
  const active: Active = {};
  const current = new Map<string, Issue>();
  const seen = store.doc<Record<string, string>>(seenPath, {});
  const fresh: Event[] = [];
  const claimed: string[] = [];
  try {
    for (const repo of c.repos) {
      const issues: Issue[] = JSON.parse(run(["issue", "list", "--repo", repo, "--label", c.label, "--state", "all", "--limit", "1000", "--json", FIELDS]) || "[]");
      for (const i of issues) {
        if (repoOf(i.url) !== repo) continue;
        current.set(i.url, i);
        const s = classify(i, c);
        const origin = { checked_at: new Date(now).toISOString(), label: i.labels.some((label) => label.name === c.label),
          author: !!i.author && c.authors.includes(login(i.author.login)), marker: s.trusted ? true : s.reason === "marker" ? false : null };
        const ev: Event[] = [{ event: "opened", url: i.url, at: i.createdAt, title: i.title.slice(0, 200), trusted: s.trusted, origin, ...(s.reason ? { reason: s.reason } : {}), ...(s.event ? { inbound: s.event } : {}), severity: s.severity }];
        if (seen[i.url] !== i.updatedAt) {
          ev.push(...moves(i.url, JSON.parse(run(["api", `repos/${repo}/issues/${i.number}/timeline`, "--paginate", "--slurp"]) || "[]").flat()));
          seen[i.url] = i.updatedAt;
        }
        fresh.push(...append(ev, path));
      }
    }
    store.setDoc(seenPath, seen);
    // Never reclaim a label removed by a human during this cycle.
    for (const e of fold(readEvents(path), now)) {
      const i = current.get(e.url);
      if (!i || !eligible(e, i, c)) continue;
      if (c.claim_label && !e.claimed) {
        try {
          const live = view(e.url, run);
          if (live.updatedAt !== i.updatedAt || !eligible(e, live, c)) continue;
          if (!hasClaim(live, c)) run(["issue", "edit", String(live.number), "--repo", repoOf(e.url)!, "--add-label", c.claim_label], c.claim_app);
          fresh.push(...append([{ event: "claimed", url: e.url, at: new Date(now).toISOString(), cycle: e.cycle, label: c.claim_label }], path));
          claimed.push(e.url);
          if (!hasClaim(live, c)) continue; // wait for a list confirming the hand-off
        } catch (err) {
          console.error(`claim-failed\t${e.url}\t${(err as Error).message}`);
          continue;
        }
      }
      if (hasClaim(i, c)) active[e.url] = { policy: handoffPolicy(c), cycle: e.cycle, updatedAt: i.updatedAt };
    }
    store.setDoc(seenPath + "_active", active);
    return { fresh, claimed };
  } catch (err) {
    store.setDoc(seenPath + "_active", {});
    throw err;
  }
}

/** Per-status counts, unresolved ages and time to verified closure (trusted escalations only). */
export function stats(all: Escalation[]) {
  const t = all.filter((e) => e.trusted);
  const ttv = t.flatMap((e) => (e.ttv_ms != null ? [e.ttv_ms] : [])).sort((a, b) => a - b);
  const h = (ms: number) => Math.round(ms / 36_000) / 100;
  const by: Record<string, number> = {};
  for (const e of t) by[e.status] = (by[e.status] ?? 0) + 1;
  const unresolved = t.filter((e) => e.unresolved_ms != null);
  return {
    trusted: t.length,
    untrusted: all.length - t.length,
    by_status: by,
    reopened: t.filter((e) => e.cycle > 1).length,
    verified: ttv.length,
    ttv_hours_median: ttv.length ? h(ttv[Math.floor((ttv.length - 1) / 2)]!) : null,
    ttv_hours_max: ttv.length ? h(ttv.at(-1)!) : null,
    unresolved: unresolved.length,
    unresolved_hours_oldest: unresolved.length ? h(Math.max(...unresolved.map((e) => e.unresolved_ms!))) : null,
  };
}

/** Worker env: only the read-only AWS profile, never credentials inherited from the daemon. */
export function workerEnv(env: Record<string, string | undefined>, c: Config | null = config()): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) if (!/^AWS_(ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN|PROFILE|DEFAULT_PROFILE|ROLE_ARN|WEB_IDENTITY_TOKEN_FILE|CONTAINER_)/.test(k)) out[k] = v;
  if (c?.aws_profile) out.AWS_PROFILE = c.aws_profile;
  return out;
}
/** Tools the investigation worker never gets: file writes, closing or editing the Issue, assuming roles. */
export const DENIED_TOOLS = ["Edit", "Write", "NotebookEdit", "Bash(gh issue close:*)", "Bash(gh issue edit:*)", "Bash(gh issue delete:*)", "Bash(gh issue transfer:*)", "Bash(aws sts assume-role:*)", "Bash(aws configure:*)"];
/** null when the configured runner cannot enforce DENIED_TOOLS: the investigation then never starts. */
export const workerArgs = (oneShotArgs: string[]): string[] | null => runnerFor(oneShotArgs).deny(oneShotArgs, DENIED_TOOLS);
export const workerPrompt = (url: string, cycle: string) => `Read ${skillRef(SKILL)} and follow it for exactly this escalation Issue (${cycle}): ${url}`;

if (import.meta.main) {
  const { values: v, positionals: p } = parseArgs({
    allowPositionals: true,
    options: {
      attribution: { type: "string" },
      note: { type: "string" },
      comment: { type: "string" },
      basis: { type: "string" },
      issuance: { type: "string" },
      record: { type: "string" },
      reason: { type: "string" },
      kind: { type: "string" },
      "plan-search": { type: "string" },
      json: { type: "boolean", default: false },
    },
  });
  const [cmd = "list", url] = p;
  const c = config();
  const current = (u: string) => fold(readEvents()).find((e) => e.url === u);
  if (cmd === "sync") {
    if (!c) process.exit(0); // not configured: nothing to ingest
    const r = sync(c);
    for (const e of r.fresh) console.log(`${e.event}\t${e.url}`);
    process.exit(0);
  }
  if (cmd === "list") {
    const all = fold(readEvents());
    if (v.json) console.log(JSON.stringify(all, null, 1));
    else for (const e of all) console.log([e.trusted ? PRIORITY[e.severity] : "untrusted", e.status, `cycle:${e.cycle}`, e.attribution ?? "-", e.url, e.title].join("\t"));
    process.exit(0);
  }
  if (cmd === "targets") {
    for (const t of securityTargets()) console.log([t.priority, t.head, t.url].join("\t"));
    process.exit(0);
  }
  if (cmd === "stats") {
    console.log(JSON.stringify(stats(fold(readEvents())), null, 1));
    process.exit(0);
  }
  const e = url ? current(url) : undefined;
  if (!e) {
    console.error("usage: security-escalations.ts {sync|list [--json]|targets|stats|show URL|record URL --attribution strong|weak|none --note T [--comment URL] [--basis own-credential|named-issuance --issuance ID --record URL]|retriage URL --reason T|ask URL --reason T --kind K --plan-search ID|check URL}");
    process.exit(2);
  }
  if (["authorize", "record", "ask"].includes(cmd)) {
    const head = process.env.QUEUE_SECURITY_HEAD ?? p[2] ?? "cycle:" + e.cycle;
    if (!authorize(e, c, head)) throw new Error("security hand-off is no longer current");
    if (cmd === "authorize") process.exit(0);
  }
  if (cmd === "show") {
    console.log(JSON.stringify({ ...e, events: readEvents().filter((x) => x.url === url) }, null, 1));
    process.exit(0);
  }
  if (cmd === "record") {
    if (!e.trusted) throw new Error("untrusted Issue: never recorded as investigated");
    const a = v.attribution as Attribution;
    if (!ATTRIBUTIONS.includes(a)) throw new Error(`--attribution must be ${ATTRIBUTIONS.join("|")}`);
    if (!v.note) throw new Error("--note is required");
    if (v.comment && !v.comment.startsWith(url + "#issuecomment-")) throw new Error("--comment must be a comment URL of this Issue");
    const err = verdictError(a, { basis: v.basis, issuance: v.issuance, record: v.record });
    if (err) throw new Error(err);
    const basis = a === "strong" ? { basis: v.basis as StrongBasis, issuance: v.issuance!.trim().slice(0, 200), record: v.record!.slice(0, 500) } : {};
    append([{ event: "triaged", url: url!, at: new Date().toISOString(), cycle: e.cycle, attribution: a, note: v.note.slice(0, 500), ...(v.comment ? { comment: v.comment } : {}), ...basis }]);
    console.log(`triaged\t${url}\tcycle:${e.cycle}\t${a}`);
    process.exit(0);
  }
  if (cmd === "retriage") {
    if (!v.reason) throw new Error("--reason is required");
    append([{ event: "retriage", url: url!, at: new Date().toISOString(), cycle: e.cycle, reason: v.reason.slice(0, 300) }]);
    console.log(`retriage\t${url}\tcycle:${e.cycle}`);
    process.exit(0);
  }
  if (cmd === "ask") {
    // The existing human-decision gate: only its kinds, only after the plans were searched.
    const q = gate(url!, v.reason ?? "", { kind: v.kind, planSearch: v["plan-search"] });
    append([{ event: "asked", url: url!, at: new Date().toISOString(), cycle: e.cycle, question: q }]);
    console.log(q);
    process.exit(0);
  }
  if (cmd === "check") {
    // Done = this cycle carries an investigation record; the worker's own exit is not the verdict.
    const ok = e.triaged || e.status !== "open";
    console.log(`${ok ? "done" : "not-triaged"}\t${url}\tcycle:${e.cycle}`);
    process.exit(ok ? 0 : 1);
  }
  process.exit(2);
}
