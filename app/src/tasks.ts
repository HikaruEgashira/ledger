#!/usr/bin/env bun
// Work-tool tasks (skills/sources/*: Slack threads, Jira issues, ...) as an event inbox (the tasks table) on the same queue as PRs: review = they asked me, respond = I asked them.
import { requireRecommendation } from "./lib/recommend.ts";
import { gate } from "./escalation.ts";
import * as store from "./lib/store.ts";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CODE_ROOT, STATE_ROOT, stateEnv } from "./lib/paths.ts";
import { parseArgs } from "node:util";
import { BATCH, commandFor, oneShot } from "./lib/worker.ts";
import { localConfig } from "./lib/org.ts";
import { cardRef, loadSources, sourceKey, sourceOf, type SourceDef } from "./lib/sources.ts";
import { askReviews, prUrls, reviewVerdict } from "./task-reviews.ts";
import { DEFAULT_LEDGER, readLedger } from "./reviewctl/core.ts";
import { exec, stableStringify, withLedgerLock } from "./lib/util.ts";
import { readMessages, threadMessages, upsertThread, type ThreadMessage } from "./threads.ts";
import { skillRef } from "./lib/extensions.ts";
import { mcpServersUsed, runnerFor } from "./lib/runner.ts";
import { codexBinary, openMcp, type Mcp } from "./lib/mcp.ts";
import { collectorOf, collectSources, judgeItems, type SourcePlan } from "./task-collect.ts";
import type { CollectedItem, Collector, CollectIo } from "./lib/collector.ts";
import { nextPace, readPace, writePace } from "./lib/sync-pace.ts";
import { pauseProvider, providerPausedUntil, rateLimitUntil } from "./queue.ts";

export const TASK_LEDGER = join(STATE_ROOT, "tasks");
export const SYNC_SKILL = "skills/sync-tasks/SKILL.md";
export const RESPOND_SKILL = "skills/respond-tasks/SKILL.md";

/** Name of a connector under skills/sources. */
export type Source = string;
/** review: someone asked me (I owe the answer). respond: I asked someone (I owe the follow-up). */
export type Axis = "review" | "respond";
/** Who holds the ball: triage = new thread activity a worker must classify first, mine = worker acts, theirs = wait (until follow_up_at), human = deferred to me, done = closed. */
export type Ball = "triage" | "mine" | "theirs" | "human" | "done";
const BALLS: Ball[] = ["triage", "mine", "theirs", "human", "done"];
export const HOLD = "Hold";
/** A watched person's item is never "did I relay it": the only question is whether I take it over; leaving it is the default. */
export const TAKE_OVER = "巻き取って自分ボールにする";
export const LEAVE = "起票しない（相手ボールのまま）";
export const WATCHED_OPTIONS = [TAKE_OVER, LEAVE];
export function checkWatchedOptions(r: { for?: string }, options: string[]): void {
  if (r.for && (options.length !== 2 || !WATCHED_OPTIONS.every((o) => options.includes(o)))) throw new Error(`a watched person's task offers only: ${WATCHED_OPTIONS.join(" / ")}`);
}
export const RETRY = "Retry";

export interface TaskRow {
  id: string; // dedupe key derived from the URL by the source: <source>:<id per SOURCE.md>
  source: Source;
  axis: Axis;
  url: string;
  title: string;
  counterpart: string;
  /** Watched person (config task_people name) whose task this is; absent = mine. */
  for?: string;
  /** "keyword": found only by a keyword search, not addressed to me; report by DM, never act in the thread. */
  via?: "keyword";
  /** false: a Slack thread that names neither me nor a watched person; it never reaches a worker. */
  involved?: boolean;
  ball: Ball;
  /** Source activity key (latest message time, issue updated); a change is new work. */
  activity: string;
  summary?: string;
  follow_up_at?: string;
  /** Own delivery timer, separate from reminders to a counterpart. */
  wait_for?: "ci" | "apply" | "merge";
  /** Source activity when the wait was last recorded, and how many waits in a row it stayed unchanged. */
  followed_activity?: string;
  follow_ups?: number;
  question?: string;
  question_id?: string;
  /** When the open question went to the human; rechecks do not move it. */
  asked_at?: string;
  options?: string[];
  answer?: { choice: string; at: string; by: "human" | "auto" };
  /** When the open question was last asked or rechecked against the source; RECHECK_MS later a worker reads it again. */
  rechecked_at?: string;
  /** Rechecks in a row that found the source activity unchanged; each doubles the next recheck interval. */
  recheck_streak?: number;
  /** Source activity seen at the last recheck. */
  recheck_activity?: string;
  /** Only an explicit worker check starts the rechecks for this question and activity. */
  evaluated_activity?: string;
  /** Recheck rounds, including unchanged intervals after the worker's evaluation. */
  rechecks?: number;
  note?: string;
  /** Related items (other sources' items, GitHub PRs) this request also lives in; shared links group tasks. */
  links?: string[];
  /** PRs the request names (from sync): candidates only, never reviewed on their own. */
  prs?: string[];
  /** PRs a worker judged asked of me (`tasks.ts review`), not yet in the review ledger; cleared once handed over. */
  review_asks?: string[];
  /** The message, quoted by the worker, that asks me for these reviews; without it a settled verdict is never posted. */
  review_asked_by?: string;
  /** PRs this request asked me to review; the task waits on the review ledger until their verdict. */
  reviews?: string[];
  /** Task activity the review ledger last received: newer activity naming the same PRs is a re-request. */
  reviews_activity?: string;
  /** Independent of ball, so a timer, a source update or a member answer cannot consume a review. */
  review_pending?: boolean;
  progress_at?: string;
  /** A reply is owed in this member's own thread since it was grouped into `to` (formal/Formal/Group.lean). */
  owes?: { to: string; since: string };
  /** The owed reply as posted: its permalink and the merged PRs or evidence of resolution without a PR. */
  replied?: { url: string; at: string; prs: string[]; note?: string };
  intake_at: string;
  synced_at: string;
  /** When a worker last recorded the ball: unthreaded activity up to then is the worker's own edit. */
  recorded_at?: string;
  /** The worker could not reach this source's MCP connector; the task waits until a sync proves it reachable again. */
  blocked_on?: { source: Source; since: string };
  /** Last resend after a block, and the source activity it was sent with. */
  released?: { at: string; activity: string; count?: number };
}

/** A worker note saying a connector was unreachable (expired auth, server still starting), not a judgement about the task. */
const BLOCKED_RE = /(?:MCP|connector|コネクタ)[^\n]{0,60}?(?:unavailable|not available|UNAUTHORIZED|\b429\b|利用不可|利用でき|使え|未提供|存在せず|無く|無い|公開されて|startup|pending)|(?:MCP|connector|コネクタ)(?:が|は|も)?\s*(?:この[^\n、。]{1,12}に(?:は|も)?)?(?:な[いく]|ありません|見当たら)|認証(?:切れ|待ち|[・\/]?(?:アクセス|接続)?(?:不足|待ち))|authentication required|ghtkn[^\n]{0,40}?(?:socket|sock)[^\n]{0,20}?(?:拒否|denial|denied)/i;
/** A multi-word product name right before the failing connector ("Google Drive MCP"); a single word may be the gateway serving a source. */
const TOOL_RE = /([A-Z][A-Za-z0-9]*(?: [A-Z][A-Za-z0-9]*)+)(?:\s*\/\s*[A-Za-z0-9]+)*\s*(?:の|参照|閲覧|用)*\s*$/;
/** Source whose connector the note says was unreachable: the tool named right before the failure, a source named near it, else the task's own. */
export function blockedSource(text: string | undefined, own: Source, sources: string[]): Source | null {
  const m = text ? BLOCKED_RE.exec(text) : null;
  if (!m) return null;
  const tool = TOOL_RE.exec(text!.slice(0, m.index))?.[1]?.toLowerCase();
  if (tool) return sources.find((s) => tool.includes(s.toLowerCase())) ?? (loadSources().find((s) => s.mcp && tool.includes(s.mcp.toLowerCase()))?.name || tool.replaceAll(" ", "-"));
  const near = text!.slice(Math.max(0, m.index - 40), m.index + m[0].length + 40).toLowerCase();
  return sources.find((s) => near.includes(s.toLowerCase())) ?? own;
}
// A connector outage suspends an answered question. Keeping its human ball also
// protects this generation from an incoming "done" until a worker records the outcome.
function resumeState(r: TaskRow): Partial<TaskRow> {
  return r.ball === "human" && r.answer ? {} :
    { ball: "mine", question: undefined, question_id: undefined, asked_at: undefined, options: undefined, answer: undefined };
}

/** Tasks blocked on `source` (recorded, or legacy notes that say so) go back to the worker once that source answered a sync. */
/** A tool without a connector here (a document viewer) answers no sync, so any sync resends its tasks once a day. */
/** A task blocked again on the same activity may lack a tool no sync can prove (a linked document's connector): one resend per day. */
export const RESEND_MS = 86_400_000;
/** No sync proves a tool without a connector is back, so its resends on unchanged activity back off: 1, 2, then every 4 days. */
const resendMs = (r: TaskRow, unsynced: boolean) => (unsynced ? RESEND_MS * 2 ** Math.min(Math.max(0, (r.released?.count ?? 1) - 1), 2) : RESEND_MS);
export function releaseBlocked(rows: TaskRow[], source: Source, sources: string[], now = Date.now()): string[] {
  const out: string[] = [];
  for (const r of rows) {
    if (r.ball === "done" || (!r.blocked_on && r.answer?.choice === HOLD)) continue;
    const on = r.blocked_on?.source ?? blockedSource(r.note ?? r.question, r.source, sources);
    const unsynced = !!r.blocked_on && !sources.includes(on!);
    if (unsynced ? now - Date.parse(r.blocked_on!.since) < RESEND_MS : on !== source) continue;
    if (r.released && r.released.activity === r.activity && now - Date.parse(r.released.at) < resendMs(r, unsynced)) continue;
    Object.assign(r, { ...resumeState(r), blocked_on: undefined, follow_up_at: undefined, note: unsynced ? `${on} 待ちから1日経過で再送` : `${source} の接続復旧で再送`, released: { at: new Date(now).toISOString(), activity: r.activity, count: r.released && r.released.activity === r.activity ? (r.released.count ?? 1) + 1 : 1 } });
    out.push(r.id);
  }
  return out;
}
const sourceNames = () => loadSources().map((s) => s.name);
/** A record or dispatch whose note says the connector was unreachable parks the task instead of asking me. */
function blockedPatch(r: TaskRow, text: string | undefined, explicit?: string): Partial<TaskRow> | null {
  if (explicit && !/^[a-z][a-z0-9-]*$/.test(explicit)) throw new Error(`--blocked-on must be a source or tool name like google-docs: ${explicit}`);
  const sources = sourceNames(), named = blockedSource(text, r.source, sources);
  // The task's own source given for a missing viewer of a linked document would be resent by that source's next sync.
  const src = explicit && !(explicit === r.source && named && !sources.includes(named)) ? explicit : named;
  return src ? { ...resumeState(r), blocked_on: { source: src, since: new Date().toISOString() }, follow_up_at: undefined, note: text } : null;
}


export function readTasks(path = TASK_LEDGER): TaskRow[] {
  return store.rows<TaskRow>(path);
}
/** Lifecycle log for Task metrics: created on first write, closed/reopened when ball enters/leaves done. */
export const eventsPath = (ledger: string) => join(dirname(ledger), "task_events");
export type TaskLifecycleEvent = { id: string; at: string; kind: "created" | "closed" | "reopened" };
export function lifecycleEvents(prev: TaskRow[], next: TaskRow[], at: string): TaskLifecycleEvent[] {
  const before = new Map(prev.map((r) => [r.id, r]));
  const out: TaskLifecycleEvent[] = [];
  for (const r of next) {
    const old = before.get(r.id);
    if (!old) {
      out.push({ id: r.id, at: r.intake_at || at, kind: "created" });
      if (r.ball === "done") out.push({ id: r.id, at, kind: "closed" });
    } else if ((old.ball === "done") !== (r.ball === "done")) out.push({ id: r.id, at, kind: r.ball === "done" ? "closed" : "reopened" });
  }
  return out;
}
export function readTaskEvents(path = TASK_LEDGER): TaskLifecycleEvent[] {
  return store.rows<TaskLifecycleEvent>(eventsPath(path));
}
export function writeTasks(path: string, rows: TaskRow[]): void {
  const previous = readTasks(path), at = new Date().toISOString();
  const events = lifecycleEvents(previous, rows, at);
  const by = new Map(previous.map(r => [r.id, r]));
  for (const r of rows) {
    const old = by.get(r.id);
    if (old && stableStringify(workState(r)) !== stableStringify(workState(old))) r.progress_at = at;
  }
  store.append(eventsPath(path), ...events);
  rows.sort((a, b) => a.id.localeCompare(b.id));
  store.setRows(path, rows, (r) => r.id);
}

export interface Incoming {
  id: string;
  source: Source;
  axis: Axis;
  url: string;
  title: string;
  counterpart: string;
  activity: string;
  ball: Ball;
  for?: string;
  via?: "keyword";
  summary?: string;
  /** GitHub PR URLs the request asks me to review. */
  prs?: string[];
  /** Slack: whether the thread names me or a watched person; set by upsert from the thread, never by the model. */
  involved?: boolean;
  /** The conversation as the source read it, for the preview; kept in the threads table, not in the ledger. */
  thread?: ThreadMessage[];
}
/** The id is derived from the URL, so DLP masking of a raw ts in agent output cannot corrupt the dedupe key. */
export function idFromUrl(url: string): string | null {
  return sourceKey(url);
}

export function validate(x: any): Incoming {
  x = { ...x, id: idFromUrl(String(x?.url ?? "")) ?? x?.id };
  // Only a URL a connector recognizes becomes a task; its id is derived from that URL, never taken from the input.
  if (!idFromUrl(String(x?.url ?? ""))) throw new Error(`invalid url: ${x?.url}`);
  if (sourceOf(x.id)?.name !== x.source) throw new Error(`invalid source: ${x.id}`);
  if (!["review", "respond"].includes(x.axis)) throw new Error(`invalid axis: ${x.id}`);
  if (!BALLS.includes(x.ball)) throw new Error(`invalid ball: ${x.id}`);
  if (typeof x.activity !== "string" || !x.activity) throw new Error(`missing activity: ${x.id}`);
  const people = taskPeople().map((p) => p.name);
  if (x.for != null && !people.includes(x.for)) throw new Error(`invalid for: ${x.id}`);
  if (x.via != null && x.via !== "keyword") throw new Error(`invalid via: ${x.id}`);
  const prs = prUrls(x.prs);
  if (x.thread != null && !threadMessages(x.thread)) throw new Error(`invalid thread: ${x.id}`);
  return { ...x, thread: x.thread == null ? undefined : threadMessages(x.thread)!, title: String(x.title ?? "").slice(0, 200), counterpart: String(x.counterpart ?? ""), prs: prs.length ? prs : undefined };
}

/** Merge one sync result: new activity re-reads the source's ball; unchanged activity keeps the worker's state. */
/** Default follow-up for a request intake already finds waiting on its counterpart. */
export { FOLLOW_UP_MS } from "./lib/follow-up.ts";
import { FOLLOW_UP_MS } from "./lib/follow-up.ts";
/** A wait re-recorded on unchanged source activity backs off (2×, 4×… FOLLOW_UP_MS, capped at 16×) so idle timers stop waking a worker daily. */
export function backoffFollowUp(r: Pick<TaskRow, "ball" | "activity" | "followed_activity" | "follow_ups">, fu: string, now = Date.now()): { follow_up_at: string; followed_activity: string; follow_ups: number } {
  const n = r.ball === "theirs" && r.followed_activity === r.activity ? (r.follow_ups ?? 0) + 1 : 0;
  const floor = n ? now + FOLLOW_UP_MS * 2 ** Math.min(n, 4) : 0;
  return { follow_up_at: Date.parse(fu) >= floor ? fu : new Date(floor).toISOString(), followed_activity: r.activity, follow_ups: n };
}

/** Activity only moves forward: a run that happens to see an older hit of the thread is not new work. */
export function newer(next: string, prev: string): boolean {
  const a = Date.parse(next), b = Date.parse(prev);
  if (!Number.isNaN(a) && !Number.isNaN(b)) return a > b;
  const x = Number(next), y = Number(prev); // epoch-style ts (Slack)
  if (Number.isFinite(x) && Number.isFinite(y)) return x > y;
  return next !== prev;
}

/** A thread stays keyword-only until any non-keyword search sees it; a keyword hit never marks a thread that involves me. */
export const keepVia = (old: TaskRow, i: Incoming): "keyword" | undefined => (old.via === "keyword" && i.via === "keyword" ? "keyword" : undefined);

const awaitingReviews = (r: TaskRow) => !!r.review_asks?.length || (!!r.reviews?.length && (r.review_pending ?? r.ball === "theirs"));
const answeredQuestion = (r: TaskRow) => r.ball === "human" && r.answer && r.answer.choice !== HOLD;
const outstanding = (r: TaskRow) => awaitingReviews(r) || r.owes || r.wait_for || r.ball === "human";
const workState = ({ synced_at, progress_at, ...state }: TaskRow) => state;

export function merge(rows: TaskRow[], incoming: Incoming[], now: string): { rows: TaskRow[]; changed: string[] } {
  const by = new Map(rows.map((r) => [r.id, r]));
  const changed: string[] = [];
  for (const i of incoming) {
    const old = by.get(i.id);
    // Waiting on someone needs a timer, or nobody ever follows up.
    const follow = i.ball === "theirs" ? { follow_up_at: new Date(Date.parse(now) + FOLLOW_UP_MS).toISOString() } : {};
    if (!old) {
      by.set(i.id, { ...i, ...follow, intake_at: now, synced_at: now });
      changed.push(i.id);
    } else if (old.ball === "human") {
      // Keep the question visible even if sync classifies the new message as done.
      if (newer(i.activity, old.activity)) {
        by.set(i.id, { ...old, title: i.title, activity: i.activity, summary: i.summary, prs: i.prs ?? old.prs,
          via: keepVia(old, i), synced_at: now, recheck_activity: old.activity, rechecks: 0,
          evaluated_activity: undefined, recheck_streak: 0, rechecked_at: undefined });
        changed.push(i.id);
      } else by.set(i.id, { ...old, title: i.title, via: keepVia(old, i), synced_at: now });
    } else if (i.ball === "done" && (awaitingReviews(old) || old.owes || old.wait_for)) {
      by.set(i.id, { ...old, title: i.title, synced_at: now });
    } else if (newer(i.activity, old.activity)) {
      // A new message is the counterpart moving: drop a stale question and follow-up timer.
      by.set(i.id, { ...old, ...i, ...(awaitingReviews(old) ? { review_pending: true } : {}), via: keepVia(old, i), question: undefined, options: undefined, answer: undefined, follow_up_at: undefined, ...follow, ...(old.wait_for ? { wait_for: old.wait_for, follow_up_at: old.follow_up_at ?? now } : {}), synced_at: now });
      changed.push(i.id);
    } else by.set(i.id, { ...old, title: i.title, via: keepVia(old, i), synced_at: now, ...(i.ball === "done" && !old.owes ? { ball: "done" as Ball } : {}) });
  }
  const next = [...by.values()];
  const prior = new Map(rows.map(r => [r.id, r]));
  const blocked = blockedPrimaries(next);
  for (const r of next) {
    const old = prior.get(r.id);
    if (r.ball === "done" && blocked.has(r.id) && old && old.ball !== "done") Object.assign(r, { ball: old.ball, follow_up_at: old.follow_up_at, wait_for: old.wait_for });
  }
  return { rows: next, changed };
}

export interface TaskTarget {
  decision?: { at: string; by: "human" | "auto" };
  url: string; // queue key: the task id
  kind: "task";
  scope: Axis | "watched" | "drive";
  head: string;
  updated: string;
  priority: number;
  /** New messages on the thread or a human answer: a change jumps the run brakes. */
  trigger: string;
}
/** Tasks a worker should run now: ball mine, an answered deferral, or a due follow-up timer. */
/** Canonical key of a source item or GitHub PR URL; other URLs do not group. */
export function refKey(url: string): string | null {
  const gh = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(url);
  return gh ? `gh:${gh[1]}#${gh[2]}` : idFromUrl(url);
}

/** One request, many places: tasks sharing a source item or PR form a group led by one primary. */
export function groups(rows: TaskRow[]): Map<string, { primary: string; members: string[] }> {
  const parent = new Map(rows.map((r) => [r.id, r.id]));
  const find = (x: string): string => (parent.get(x) === x ? x : (parent.set(x, find(parent.get(x)!)), parent.get(x)!));
  const owner = new Map<string, string>();
  for (const r of rows)
    for (const k of [r.id, ...(r.links ?? []).map(refKey)].filter(Boolean) as string[]) {
      const o = owner.get(k);
      if (o) parent.set(find(r.id), find(o));
      else owner.set(k, r.id);
    }
  const rank = (r: TaskRow) => (sourceOf(r.id)?.record ? 0 : 1);
  const by = new Map<string, TaskRow[]>();
  for (const r of rows) by.set(find(r.id), [...(by.get(find(r.id)) ?? []), r]);
  const out = new Map<string, { primary: string; members: string[] }>();
  for (const g of by.values()) {
    // The system of record (record: true) leads over conversations, then the earliest intake.
    const [p, ...rest] = [...g].sort((a, b) => rank(a) - rank(b) || a.intake_at.localeCompare(b.intake_at));
    const v = { primary: p!.id, members: rest.map((r) => r.id) };
    for (const r of g) out.set(r.id, v);
  }
  return out;
}
/** The exact group read by show. Source activity, a changed decision or regrouping invalidates it. */
export function groupVersion(rows: TaskRow[], id: string): string {
  const g = groups(rows).get(id);
  if (!g) throw new Error(`not in tasks: ${id}`);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const inputs = [g.primary, ...g.members].map(key => workState(byId.get(key)!));
  return new Bun.CryptoHasher("sha256").update(stableStringify(inputs)).digest("hex");
}

function requireSeen(rows: TaskRow[], id: string, seen?: string): void {
  if (!seen && !groups(rows).get(id)?.members.length && process.env.LEDGER_JOB !== "1") return;
  if (seen !== groupVersion(rows, id)) throw new Error(`Read show ${id} and its group again, then pass --seen <version>`);
}

const isPrimary = (gs: ReturnType<typeof groups>, id: string) => gs.get(id)?.primary === id;

/** Quiet time after the newest counterpart message before a woken task is worked. */
export const QUIET_MS = 60_000;
/** An unanswered question is read again this long after it was asked: the source may have settled it without me. */
export const RECHECK_MS = 2 * 86_400_000;
const recheckMs = (r: TaskRow) => RECHECK_MS * 2 ** Math.min(r.recheck_streak ?? 0, 3);
const unread = (r: TaskRow) => r.recheck_activity !== undefined && r.recheck_activity !== r.activity;
// Older rows can include automatic ticks but no evidence that a worker evaluated this question.
const rounds = (r: TaskRow) => !unread(r) && r.evaluated_activity === r.activity ? r.rechecks ?? 0 : 0;
const waitingHuman = (r: TaskRow, now: number) => r.ball === "human" && !r.answer && !r.blocked_on &&
  (unread(r) ? !(now - activityMs(r.activity) < QUIET_MS) : !(Date.parse(r.rechecked_at ?? "") > now - recheckMs(r)));
export const recheckDue = (r: TaskRow, now = Date.now()) => waitingHuman(r, now);
/** A fresh linked conversation or outstanding reply still needs the primary. */
function idleQuestions(rows: TaskRow[], due: (r: TaskRow) => boolean): string[] {
  const gs = groups(rows), byId = new Map(rows.map((r) => [r.id, r]));
  return rows.filter((r) => due(r) && (!isPrimary(gs, r.id) ||
    !gs.get(r.id)!.members.some((m) => byId.get(m)?.ball === "triage" || byId.get(m)?.ball === "mine" || outstanding(byId.get(m)!)))).map((r) => r.id);
}
/** Only an unchanged question already read by a worker can advance without another one. */
export const quietRecheck = (r: TaskRow, now = Date.now()) => recheckDue(r, now) && rounds(r) > 0;
/** Due rechecks of unchanged sources, recorded without a worker (members with fresh activity still wake the primary). */
export const quietRechecks = (rows: TaskRow[], now = Date.now()) =>
  idleQuestions(rows, (r) => quietRecheck(r, now));
/** One round after an explicit evaluation or during a later unchanged interval. */
export const restartRecheck = (r: TaskRow, at: string): TaskRow => ({
  ...r,
  rechecked_at: at,
  evaluated_activity: r.activity,
  rechecks: rounds(r) + 1,
  recheck_streak: r.recheck_activity === r.activity ? (r.recheck_streak ?? 0) + 1 : 0,
  recheck_activity: r.activity,
});
export function dispatchQuestion(r: TaskRow, question: string, options: string[], at: string): TaskRow {
  if (r.ball === "human" && !r.answer && r.question === question &&
      JSON.stringify(r.options ?? []) === JSON.stringify(options)) return r;
  return { ...r, ball: "human", question, question_id: crypto.randomUUID(), asked_at: at, options, answer: undefined, follow_up_at: undefined,
    rechecked_at: at, recheck_activity: r.activity, recheck_streak: 0, rechecks: 0, evaluated_activity: undefined };
}

const needsRead = (r: TaskRow, now: number) => recheckDue(r, now) && !quietRecheck(r, now);
const memberDue = (r: TaskRow, now: number) => !r.blocked_on && (answeredQuestion(r) || needsRead(r, now) ||
  (r.ball === "mine" && !awaitingReviews(r)) || (r.ball === "theirs" && !!(r.wait_for || (r.owes && !awaitingReviews(r))) &&
    (!r.follow_up_at || Date.parse(r.follow_up_at) <= now)));

export function taskTargets(all: TaskRow[], now = Date.now()): TaskTarget[] {
  const rows = inScope(all, now, true);
  const out: TaskTarget[] = [];
  const gs = groups(rows);
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const r of rows) {
    if (!isPrimary(gs, r.id) || r.blocked_on) continue; // a member is worked through its primary; a blocked one waits for its connector
    const members = gs.get(r.id)!.members.map((m) => byId.get(m)!);
    const due = r.ball === "theirs" && (r.follow_up_at ? Date.parse(r.follow_up_at) <= now : !!r.wait_for);
    const answered = [r, ...members].find(m => !m.blocked_on && answeredQuestion(m))?.answer;
    // New activity on a linked thread/issue, or an owed reply whose timer fired (Group.lean GR7: reply once resolved).
    const owed = members.some((m) => memberDue(m, now));
    const reads = members.filter(m => needsRead(m, now)).map(m => [m.id, m.rechecked_at, m.question]);
    const fresh = [r, ...members].filter((m) => m.ball === "triage" && !m.blocked_on);
    const recheck = recheckDue(r, now) && !(quietRecheck(r, now) && !fresh.length && !owed);
    if (r.ball !== "mine" && !fresh.length && !due && !answered && !owed && !recheck) continue;
    // A conversation still moving is read once it pauses, not once per message.
    // A review ask that already names its PR is complete, so it is read at once.
    const asked = fresh.some((m) => m.axis === "review" && !m.for && m.prs?.length);
    if (r.ball !== "mine" && !due && !answered && !owed && !asked && !recheck && fresh.some((m) => now - activityMs(m.activity) < QUIET_MS)) continue;
    const activity = JSON.stringify([r, ...members].map((m) => [m.id, m.activity, m.answer?.at, m.review_pending, m.owes?.since, m.ball, m.wait_for, m.wait_for && m.follow_up_at]));
    out.push({
      url: r.id,
      kind: "task",
      ...(answered ? { decision: { at: answered.at, by: answered.by } } : {}),
      // Watched people's tasks only ever get read and dispatched, so they route as their own scope.
      // An owned Jira ticket with PRs is a multi-step project the worker must orchestrate, so it routes as `drive` (sonnet).
      scope: r.for ? "watched" : r.source === "jira" && !r.via && (r.links ?? []).some((u) => /github\.com\/[^/]+\/[^/]+\/pull\/\d+/.test(u)) ? "drive" : r.axis,
      // Recovery is fresh work even if the blocked worker exits in the same
      // tick. It is not a new human trigger and still counts toward the burst cap.
      head: answered && r.released ? activity + "|" + r.released.at : activity,
      updated: [r.ball, due ? r.follow_up_at : "", answered?.at ?? "", recheck ? `recheck:${r.rechecked_at ?? ""}` : reads.length ? JSON.stringify(reads) : ""].join("|"),
      priority: recheck && r.ball === "human" ? 75 : r.axis === "review" ? 55 : 65,
      trigger: [activity, answered?.at ?? ""].join("|"),
    });
  }
  return out;
}

// Legacy rows have no UUID. Bind their displayed version to the stored question and answer.
const taskQuestionId = (r: TaskRow) =>
  Bun.SHA256.hash(JSON.stringify([r.id, r.question_id, r.question, r.options, r.answer?.at]), "hex");

export interface PendingTask {
  question_id: string;
  id: string;
  url: string;
  source: Source;
  axis: Axis;
  title: string;
  question: string;
  options: string[];
  /** Unset for a question asked before the time was recorded. */
  asked_at?: string;
  held: boolean;
}
export function pendingTasks(all: TaskRow[], now = Date.now()): PendingTask[] {
  const rows = inScope(all, now, true);
  return rows
    .filter((r) => r.ball === "human" && r.question && (!r.answer || r.answer.choice === HOLD))
    .map((r) => ({
      id: r.id,
      url: r.url,
      source: r.source,
      axis: r.axis,
      title: r.title,
      question: r.question!,
      question_id: taskQuestionId(r),
      options: [...new Set([...(r.options ?? []), RETRY, HOLD])],
      asked_at: r.asked_at,
      held: r.answer?.choice === HOLD,
    }));
}

function update(path: string, id: string, f: (r: TaskRow) => TaskRow, worker?: { seen?: string; cover?: boolean; closing?: boolean }): TaskRow {
  return withLedgerLock(path, () => {
  const rows = readTasks(path);
  const i = rows.findIndex((r) => r.id === id);
  if (i < 0) throw new Error(`not in tasks: ${id}`);
  if (worker) requireSeen(rows, id, worker.seen);
  const before = rows[i]!;
  if (worker?.closing && awaitingReviews(before)) throw new Error(id + " is awaiting review ledger verdicts");
  const covered = worker?.cover ? new Set(groups(rows).get(id)?.members) : undefined;
  rows[i] = f(before);
  if (awaitingReviews(before) && before.reviews?.length) rows[i]!.review_pending = true;
  const current = rows[i]!;
  // A reply also adds its PRs as links; the debt it just discharged must not come back.
  if (current.replied === before.replied && (current.links !== before.links || worker?.cover)) {
    const group = groups(rows).get(id)!;
    if (group.primary !== id && before.ball !== "done" && owesReply(current, storedAsked(path))) {
      const now = new Date().toISOString();
      current.owes = { to: group.primary, since: current.owes?.since ?? now };
      const primary = rows.find(r => r.id === group.primary)!;
      if (primary.ball === "done" || (primary.ball === "theirs" && !awaitingReviews(primary) && !before.owes)) primary.ball = "mine";
    }
  }
  const next = covered ? settleMembers(rows, id, new Date().toISOString(), storedAsked(path), covered) : rows;
  if (worker?.closing) {
    if (groups(next).get(id)?.members.some(m => !covered?.has(m))) throw new Error("read the newly linked group before closing");
    const blocked = closeBlocker(next, id);
    if (blocked) throw new Error(blocked);
  }
  writeTasks(path, next);
  return rows[i]!;
  });
}

export const historyPath = (ledger: string) => join(dirname(ledger), "task_decisions");
export function decideTask(path: string, id: string, choice: string, custom = false, by: "human" | "auto" = "human", questionId?: string): TaskRow {
  return update(path, id, (r) => {
    if (r.ball !== "human" || !r.question || (questionId !== undefined &&
        (questionId !== taskQuestionId(r) || (r.answer && r.answer.choice !== HOLD)))) throw new Error("question is stale");
    const allowed = [...(r.options ?? []), RETRY, HOLD];
    const c = choice.trim();
    if (custom ? !c || c.length > 2000 : !allowed.includes(c)) throw new Error(`invalid choice: ${c.slice(0, 80)}`);
    const answer = { choice: c, at: new Date().toISOString(), by };
    store.append(historyPath(path), { id, question: r.question, options: allowed, ...(r.asked_at ? { asked_at: r.asked_at } : {}), ...answer });
    if (r.for && c === LEAVE) return { ...r, ball: "theirs" as Ball, follow_up_at: new Date(Date.parse(answer.at) + FOLLOW_UP_MS).toISOString(), question: undefined, options: undefined, answer: undefined, note: `${r.for} 宛: 相手ボールのまま` };
    return { ...r, answer };
  });
}

/** Ball left the worker: anything but mine, or parked on an unreachable connector; an answered question still unconsumed counts as not done. */
export const settled = (r: TaskRow | undefined) => !r || !!r.blocked_on || (r.ball !== "mine" && r.ball !== "triage" && !(r.ball === "human" && r.answer && r.answer.choice !== HOLD));

// Keyword searches rotate: a few per run, each only since its own last search, to stay under search rate limits.
export const KEYWORDS_PER_RUN = 3;
const keywordStatePath = (ledger: string) => join(dirname(ledger), "task_sync_keywords");
// Keyword state is per source; bare keys are slack's from before sources were generic.
const kwKey = (source: string, q: string) => (source === "slack" ? q : `${source}:${q}`);
export function keywordPlan(keywords: string[], last: Record<string, string>, now = Date.now(), perRun = KEYWORDS_PER_RUN, source = "slack"): { q: string; after: string }[] {
  const floor = now - 86_400_000;
  const at = (k: string) => Date.parse(last[kwKey(source, k)] ?? "") || 0;
  return [...keywords]
    .sort((a, b) => at(a) - at(b))
    .slice(0, perRun)
    .map((q) => ({ q, after: new Date(Math.max(at(q), floor)).toISOString() }));
}
function markKeywords(ledger: string, source: string, searched: string[], now = new Date().toISOString()): void {
  const state = store.doc<Record<string, string>>(keywordStatePath(ledger), {});
  for (const k of searched) state[kwKey(source, k)] = now;
  store.setDoc(keywordStatePath(ledger), state);
}

// Coverage cursors per source: each run scans only from here, so a run never has to cover the whole lookback at once.
export const LOOKBACK_MS = 14 * 86_400_000;
const watermarkPath = (ledger: string) => join(dirname(ledger), "task_sync_watermark");
/** Recent pass: the last day is read oldest-first from its own cursor, so a run that stops early never skips the middle. */
export const RECENT_MS = 86_400_000;
export type Pass = "backfill" | "recent";
// Slack's cursors keep their original keys so existing state carries over.
const cursorKey = (source: string, pass: Pass) =>
  source === "slack" ? (pass === "recent" ? "slack_recent_covered_until" : "slack_covered_until") : `${source}_${pass}_covered_until`;
export function readWatermark(ledger: string, now = Date.now(), source = "slack", pass: Pass = "backfill"): string {
  const lookback = pass === "recent" ? RECENT_MS : LOOKBACK_MS;
  try {
    const at = store.doc<Record<string, string>>(watermarkPath(ledger), {})[cursorKey(source, pass)] ?? "";
    if (Date.parse(at) > now - lookback) return at;
  } catch {}
  return new Date(now - lookback).toISOString();
}
/** Advance only forward: a run reports the newest time it fully covered, never past now. */
export function advance(ledger: string, until: string, now = Date.now(), source = "slack", pass: Pass = "backfill"): string {
  const key = cursorKey(source, pass);
  const t = Date.parse(until);
  if (Number.isNaN(t) || t > now + 60_000) throw new Error(`invalid ${key}: ${until}`);
  const cur = readWatermark(ledger, now, source, pass);
  if (t <= Date.parse(cur)) return cur;
  store.setDoc(watermarkPath(ledger), { ...store.doc<Record<string, string>>(watermarkPath(ledger), {}), [key]: until });
  return until;
}

/** Enabled connectors: config `task_sources` (names) or every connector under skills/sources. */
export function enabledSources(all = loadSources()): SourceDef[] {
  const want: unknown = localConfig().task_sources;
  return Array.isArray(want) ? all.filter((s) => want.includes(s.name)) : all;
}
/** Extra search terms per source (own names, watched topics) live in config, not in the published connector. */
function sourceList(name: string, key: string): string[] {
  const v: unknown = localConfig()[`task_${name}_${key}`];
  return Array.isArray(v) ? v.filter((k): k is string => typeof k === "string" && !!k.trim()) : [];
}
const sourceKeywords = (name: string) => sourceList(name, "keywords");
/** Scopes never taken in (the id's middle part, e.g. a Slack test channel), whichever search found them. */
const sourceExcluded = (name: string) => new Set(sourceList(name, "exclude_scopes"));
export const excludedScope = (id: string, excluded: (source: string) => Set<string> = sourceExcluded): boolean => {
  const [source, scope] = id.split(":");
  if (!source || !scope) return false;
  for (const e of excluded(source)) if (e.endsWith("*") ? scope.startsWith(e.slice(0, -1)) : scope === e) return true;
  return false;
};
/** One pass over the ledger reads each source's list once: parsing config per row held serve's event loop for 30 s a tick. */
export const scopeFilter = (read: (source: string) => Set<string> = sourceExcluded) => {
  const seen = new Map<string, Set<string>>();
  return (id: string): boolean => excludedScope(id, (s) => seen.get(s) ?? seen.set(s, read(s)).get(s)!);
};
/** Assignee placeholders a connector writes when nobody owns the item. */
const UNASSIGNED = new Set(["", "未アサイン", "未割当", "未設定", "unassigned"]);
/** Posters whose threads are notifications (bots, app relays), config `task_ignore_counterparts`. */
const ignoredCounterparts = () => {
  const v: unknown = localConfig().task_ignore_counterparts;
  return new Set(Array.isArray(v) ? v.filter((k): k is string => typeof k === "string") : []);
};
/** My own posting names (config `task_self_authors`): my replies are not the counterpart moving. */
const selfAuthors = () => {
  const v: unknown = localConfig().task_self_authors;
  return new Set(Array.isArray(v) ? v.filter((k): k is string => typeof k === "string") : []);
};
/** My Slack IDs (`self_ids`, else `notify_slack_user`). */
function slackSelfIds(): string[] {
  const self = sourceList("slack", "self_ids");
  const notify: unknown = localConfig().notify_slack_user;
  if (!self.length && typeof notify === "string" && notify.trim()) self.push(notify.trim());
  return self;
}
/** Self names plus the display names a thread's `<@ID|name>` mentions give my IDs, so a renamed poster still counts as me. */
export function selfNamesIn(thread: { text: string }[] | undefined, self: Set<string>, ids: string[]): Set<string> {
  const out = new Set(self);
  for (const m of thread ?? []) for (const [, id, name] of m.text.matchAll(/<@([A-Z0-9]+)\|([^>]+)>/g)) if (ids.includes(id!)) out.add(name!);
  return out;
}
/** A thread holding only my messages that mention someone else is my ask with no answer yet: it waits on them from the start, so no worker asks again minutes later. */
export function unansweredAsk(thread: { author: string; text: string }[] | undefined, self: Set<string>, ids: string[]): boolean {
  if (!thread?.length || !thread.every((m) => self.has(m.author) || ids.includes(m.author))) return false;
  return thread.some((m) => [...m.text.matchAll(/<(?:@|!subteam\^)([A-Z0-9]+)/g)].some(([, id]) => !ids.includes(id!)));
}
/** Whether someone else addressed me in a Slack conversation (a DM, or a mention of me or my group); undefined when it was never read. */
export function askedOfMe(id: string, thread: { author: string; text: string }[], self: Set<string>, ids: string[]): boolean | undefined {
  if (sourceOf(id)?.name !== "slack") return undefined;
  if (/^[DG]/.test(id.split(":")[1] ?? "")) return true;
  if (!thread.length) return undefined;
  return thread.some((m) => !self.has(m.author) && !ids.includes(m.author) && ids.some((x) => m.text.includes(`<@${x}`) || m.text.includes(`<!subteam^${x}`)));
}
export type Asked = (id: string) => boolean | undefined;
function storedAsked(path: string): Asked {
  const db = store.dbFor(path), self = selfAuthors(), ids = [...slackSelfIds(), ...sourceList("slack", "mention_ids")];
  return (id) => (ids.length ? askedOfMe(id, readMessages(db, id), self, ids) : undefined);
}
/** Activity capped at the newest timed message not written by me, so my own reply does not wake the task again. */
export function counterpartActivity(activity: string, thread: { author: string; at: string }[] | undefined, self: Set<string>): string {
  if (!thread?.length || !self.size) return activity;
  const last = thread.findLast((m) => !self.has(m.author))?.at;
  return last && activityMs(last) < activityMs(activity) ? last : activity;
}
/** Without a thread to tell authors apart, activity no later than the worker's last record is its own edit, not the counterpart moving. */
export function ownEditCapped(activity: string, hasThread: boolean, old: Pick<TaskRow, "activity" | "recorded_at"> | undefined): string {
  if (hasThread || !old?.recorded_at || !newer(activity, old.activity)) return activity;
  return activityMs(activity) <= Date.parse(old.recorded_at) ? old.activity : activity;
}
/** Source activity as epoch ms: ISO (Jira) or epoch-seconds ts (Slack); NaN when unknown. */
export function activityMs(a: string): number {
  const t = Date.parse(a);
  if (!Number.isNaN(t)) return t;
  const x = Number(a);
  return Number.isFinite(x) ? x * 1000 : NaN;
}
/** Days without source activity after which a waiting row leaves the inbox, config `task_stale_days`; 0 = off. */
const staleDays = () => {
  const v: unknown = localConfig().task_stale_days;
  return typeof v === "number" && v > 0 ? v : 0;
};
/** Why nobody needs to look at a row, by fixed rule on its fields; null = in the inbox. */
export function ignoreReason(r: TaskRow, counterparts: Set<string> = ignoredCounterparts(), excluded = (id: string) => excludedScope(id), stale = staleDays(), now = Date.now(), latest = activityMs(r.activity)): string | null {
  if (excluded(r.id)) return "excluded_scope";
  if (r.involved === false) return "not_involved";
  if (counterparts.has(r.counterpart.trim())) return "ignored_counterpart";
  // A watched person's item they hold: I only ever take one over when it reaches me, never chase it for them.
  if (r.for && r.ball === "theirs") return "watched_theirs";
  // An item I filed that nobody owns is my own backlog, not a wait: follow-ups have nobody to nudge.
  if (r.axis === "respond" && r.ball === "theirs" && !r.wait_for && UNASSIGNED.has(r.counterpart.trim())) return "unassigned_own";
  // Nobody moved the source for a while: an unanswered question goes quiet until the next activity revives it.
  const t = latest;
  const waiting = r.ball === "human" && (!r.answer || r.answer.choice === HOLD);
  if (stale && waiting && t < now - stale * 86_400_000) return "stale";
  return null;
}
/** Newest activity per group primary; owed work (mine, triage) counts as now. */
function groupLatest(rows: TaskRow[]): (id: string) => number {
  const gs = groups(rows), latest = new Map<string, number>();
  for (const r of rows) {
    const k = gs.get(r.id)!.primary, t = r.ball === "mine" || r.ball === "triage" ? Infinity : activityMs(r.activity);
    if (!(t <= (latest.get(k) ?? -Infinity))) latest.set(k, t);
  }
  return (id) => latest.get(gs.get(id)!.primary) ?? NaN;
}
function blockedPrimaries(rows: TaskRow[]): Set<string> {
  const gs = groups(rows);
  return new Set(rows.filter(r => outstanding(r) && !isPrimary(gs, r.id)).map(r => gs.get(r.id)!.primary));
}

// Ignored rows stay in the ledger (dedupe; a change in owner or ball brings them back) but leave the inbox.
const inScope = (rows: TaskRow[], now = Date.now(), keepStale = false) => {
  const cp = ignoredCounterparts(), days = staleDays();
  // Staleness is per group: a linked member moving (newer activity, or owed work) keeps its primary awake.
  const latest = groupLatest(rows), excluded = scopeFilter();
  return rows.filter((r) => {
    if (r.source === "host-resource") return true;
    const why = ignoreReason(r, cp, excluded, days, now, latest(r.id));
    return !why || (keepStale && why === "stale");
  });
};
// Alert channels: every bot alert there is a request to investigate, whoever it mentions.
const sourceAlertChannels = (name: string) => sourceList(name, "alert_channels");
/** Slack IDs that make a thread mine: me (config `task_slack_self_ids`, default `notify_slack_user`), watched people, and `task_slack_mention_ids` (my user groups). */
export function slackInvolvedIds(): Set<string> {
  const self = slackSelfIds();
  return new Set([...self, ...sourcePeople("slack").map((p) => p.id), ...sourceList("slack", "mention_ids")]);
}
/** A Slack thread is mine only when it is a DM, an alert or own channel (`task_slack_own_channels`), or a message there names or is written by one of `ids`; a missing thread is not evidence. */
export function slackInvolved(id: string, thread: ThreadMessage[] | undefined, ids: Set<string>, alerts: Set<string>, selfNames: Set<string>): boolean {
  const scope = id.split(":")[1] ?? "";
  if (/^[DG]/.test(scope) || alerts.has(scope)) return true; // alerts: alert_channels plus own_channels (my team's channels)
  if (!thread?.length) return false;
  return thread.some((m) => ids.has(m.author) || selfNames.has(m.author) || [...ids].some((x) => m.text.includes(`<@${x}`) || m.text.includes(`<!subteam^${x}`)));
}

/** Other people whose requests also enter this inbox (visibility only; workers never act as them). */
/** Identity is per tool: `ids` maps a source name to that person's handle there, as its connector defines "me". */
export interface Person { name: string; ids: Record<string, string> }
export function taskPeople(): Person[] {
  const v: unknown = localConfig().task_people;
  return Array.isArray(v) ? v.filter((p): p is Person => typeof p?.name === "string" && !!p.name.trim() && typeof p.ids === "object" && !!p.ids) : [];
}
/** The people a source can collect for: those with a handle in that tool. */
export const sourcePeople = (name: string, people = taskPeople()) =>
  people.filter((p) => typeof p.ids[name] === "string" && p.ids[name]!.trim()).map((p) => ({ name: p.name, id: p.ids[name]! }));

/** Open conversations of a source, newest first: replies that do not mention me reach no search, so the main sync re-reads them. */
export const WATCH_LIMIT = 30;
export function watchedThreads(rows: TaskRow[], source: string, limit = WATCH_LIMIT): string[] {
  return rows.filter((r) => r.source === source && r.ball !== "done" && !r.via && !r.for && r.involved !== false)
    .sort((a, b) => b.activity.localeCompare(a.activity)).slice(0, limit).map((r) => r.url);
}
/** Keys of every open task in a system of record: its search lists unfinished items only, so a finished one is found by asking for these keys. */
export function openRecords(rows: TaskRow[], source: string): string[] {
  return rows.filter((r) => r.source === source && r.ball !== "done").map((r) => r.id.slice(source.length + 1));
}
/** Keyword searches run in their own worker, so `via` is stamped by which run upserted, never by a model's judgment. */
/** mention: the recent pass alone, run every minute so a request reaches the inbox fast. */
export type SyncPhase = "main" | "keyword" | "mention";
function syncPlan(path: string, sources: SourceDef[], now: number, phase: SyncPhase) {
  const state = store.doc<Record<string, string>>(keywordStatePath(path), {});
  const rows = phase === "main" ? readTasks(path) : [];
  const plan = sources.map((s) => ({
    source: s.name,
    connector: s.path.slice(CODE_ROOT.length + 1),
    mcp: s.mcp,
    recent_from: readWatermark(path, now, s.name, "recent"),
    backfill_from: readWatermark(path, now, s.name, "backfill"),
    keywords: keywordPlan(sourceKeywords(s.name), state, now, KEYWORDS_PER_RUN, s.name),
    alert_channels: sourceAlertChannels(s.name),
    people: sourcePeople(s.name),
    watch: watchedThreads(rows, s.name),
    ...(s.record && phase === "main" ? { open: openRecords(rows, s.name) } : {}),
  }));
  const run = phase === "main"
    ? plan.map((p) => ({ ...p, keywords: [] }))
    : phase === "mention"
    ? plan.map((p) => ({ source: p.source, connector: p.connector, mcp: p.mcp, recent_from: p.recent_from }))
    : plan.filter((p) => p.keywords.length).map((p) => ({ source: p.source, connector: p.connector, mcp: p.mcp, keywords: p.keywords }));
  return run;
}
/** What a collector is given for the phase, with every list present. */
export function collectPlans(path: string, sources: SourceDef[], now: number, phase: SyncPhase): SourcePlan[] {
  return syncPlan(path, sources, now, phase).map((p) => ({ keywords: [], alert_channels: [], people: [], watch: [], ...p, path: sources.find((s) => s.name === p.source)!.path }));
}
export function syncPrompt(path: string, sources = enabledSources(), now = Date.now(), phase: SyncPhase = "main"): string | null {
  const run = syncPlan(path, sources, now, phase);
  if (!run.length) return null;
  return `Read ${skillRef(SYNC_SKILL)} and follow it exactly once, then exit. The task sync started you as its collector: call the MCP tools yourself, wait for a server that is still starting, and finish with the upsert the skill describes. ${SOURCES}${JSON.stringify(run)}`;
}

/** Tasks whose PRs the review ledger has settled go back to the worker to report the verdict where they were asked. */
export function settleReviews(rows: TaskRow[], ledgerRows: Record<string, any>[], now: string): string[] {
  const out: string[] = [];
  for (const r of rows) {
    if (!awaitingReviews(r) || !r.reviews?.length || r.review_asks?.length || r.ball === "human") continue;
    const verdict = reviewVerdict(r.reviews, ledgerRows);
    if (!verdict) continue;
    r.review_pending = false;
    r.progress_at = now;
    if (!r.review_asked_by && !r.owes && !r.wait_for && !blockedPrimaries(rows).has(r.id)) {
      Object.assign(r, { ball: "done", follow_up_at: undefined, note: "依頼の引用がないレビューは報告しない", reviews_activity: r.activity, synced_at: now });
      continue;
    }
    Object.assign(r, { ball: "mine", follow_up_at: undefined, note: `レビュー台帳で完了: ${verdict}`, reviews_activity: r.activity, synced_at: now });
    out.push(r.id);
  }
  return out;
}
/** Only a worker's hand-off (`review_asks`) reaches the review ledger: a PR named in a thread, even again after a verdict, is never reviewed by itself. */
export function linkReviews(r: TaskRow, prs: string[], now: string): boolean {
  if (!prs.length) return false;
  const fresh = prs.filter((u) => !(r.reviews ?? []).includes(u));
  Object.assign(r, {
    axis: "review", ball: "theirs", review_pending: true, reviews: [...(r.reviews ?? []), ...fresh], links: [...new Set([...(r.links ?? []), ...fresh])], reviews_activity: r.activity,
    review_asks: (r.review_asks ?? []).filter((u) => !prs.includes(u)),
    follow_up_at: r.wait_for ? r.follow_up_at ?? now : new Date(Date.parse(now) + FOLLOW_UP_MS).toISOString(), note: fresh.length ? "レビュー台帳へ連携" : "再レビュー依頼をレビュー台帳へ連携", question: undefined, options: undefined, answer: undefined,
  });
  if (!r.review_asks?.length) delete r.review_asks;
  return true;
}
/** PRs a worker handed over that have not reached the review ledger yet: retried every sync until they land. */
/** PRs another team was already asked to review are theirs: drop them, and close the task when nothing of mine is left. */
export function dropOwnedReviews(r: TaskRow, skipped: string[], now: string): boolean {
  if (!skipped.length) return false;
  r.review_asks = (r.review_asks ?? []).filter((u) => !skipped.includes(u));
  if (!r.review_asks.length) delete r.review_asks;
  if (!r.review_asks && !r.reviews?.length) delete r.review_pending;
  if (!r.review_asks && !r.reviews?.length && !r.owes && !r.wait_for && r.ball !== "human") Object.assign(r, { ball: "done", follow_up_at: undefined, note: "他チームにレビュー割当済み", synced_at: now });
  return true;
}
/** Team slugs (config `task_review_owner_teams`) whose request on a PR makes it not mine. */
const ownerTeams = () => {
  const v: unknown = localConfig().task_review_owner_teams;
  return new Set(Array.isArray(v) ? v.filter((k): k is string => typeof k === "string").map((k) => k.toLowerCase()) : []);
};
const canRequestReview = (r: TaskRow) => !r.for && !r.via && r.involved !== false && r.ball !== "human" && !r.blocked_on;
export const owedReviews = (r: TaskRow): string[] => canRequestReview(r) ? r.review_asks ?? [] : [];
function intakeFromTasks(path: string, only?: string): void {
  for (const r of readTasks(path)) {
    if (only && r.id !== only) continue;
    const owed = owedReviews(r);
    if (!owed.length) continue;
    const res = askReviews(owed, r.id, undefined, undefined, ownerTeams(), JSON.stringify([r.activity, r.review_asked_by]));
    for (const f of res.failed) console.error(`review-intake-failed\t${r.id}\t${f}`);
    for (const u of res.skipped) console.log(`review-owned-elsewhere\t${r.id}\t${u}`);
    if (!res.asked.length && !res.skipped.length) continue;
    const linked = withLedgerLock(path, () => {
      const all = readTasks(path);
      const x = all.find((y) => y.id === r.id);
      const now = new Date().toISOString();
      if (!x || x.activity !== r.activity || x.review_asked_by !== r.review_asked_by || !canRequestReview(x) ||
          !owed.every(u => x.review_asks?.includes(u))) return false;
      const dropped = dropOwnedReviews(x, res.skipped, now);
      if (dropped && x.ball === "done" && blockedPrimaries(all).has(x.id)) x.ball = "mine";
      const recorded = linkReviews(x, res.asked, now);
      if (dropped || recorded) writeTasks(path, all);
      return recorded;
    });
    if (!linked || !res.asked.length) continue;
    console.log(`review-asked\t${r.id}\t${res.asked.join(",")}`);
  }
}
function settleFromLedger(path: string): void {
  intakeFromTasks(path);
  const ledger = withLedgerLock(DEFAULT_LEDGER, () => readLedger(DEFAULT_LEDGER));
  withLedgerLock(path, () => {
    const rows = readTasks(path);
    const empty = rows.filter(r => r.review_pending && !r.reviews?.length && !r.review_asks?.length);
    for (const r of empty) delete r.review_pending;
    const waiting = rows.filter(awaitingReviews);
    const done = settleReviews(rows, ledger, new Date().toISOString());
    // A silent settlement changes the row too, but has no worker notification.
    if (empty.length || waiting.some((r) => !awaitingReviews(r))) writeTasks(path, rows);
    for (const id of done) console.log(`review-settled\t${id}`);
  });
}

/** What a sync can add to the inbox: a new item, or new activity on a known one. */
const inboxKey = (rows: TaskRow[]) => JSON.stringify(rows.map((r) => [r.id, r.activity]).sort());
/** Upsert flags that say how far a source was read. Inside a sync they wait here, per phase, for the run's log to back them. */
const CURSOR_FLAGS = ["collected", "keywords-searched", "ended", "recent-covered-until", "covered-until"] as const;
/** A phase moves only the cursors of the searches it was given. */
const PHASE_FLAGS: Record<SyncPhase, readonly string[]> = { main: CURSOR_FLAGS, keyword: ["collected", "keywords-searched"], mention: ["collected", "recent-covered-until"] };
type Claims = Partial<Record<(typeof CURSOR_FLAGS)[number], string[]>>;
const claimsPath = (path: string) => join(dirname(path), "task_sync_claims");
/** Splits the run's sources by proof of reading: reported as collected, and its MCP server answered a call in the log. */
export function backedClaims(claims: Claims, sources: { source: string; mcp: string }[], output: string, phase: SyncPhase = "main"): { args: string[]; missed: string[] } {
  const used = mcpServersUsed(output);
  const read = new Set(sources.filter((s) => claims.collected?.includes(s.source) && (s.mcp === "gh" || used.some((u) => u.includes(s.mcp.toLowerCase())))).map((s) => s.source));
  return {
    args: CURSOR_FLAGS.filter((f) => PHASE_FLAGS[phase].includes(f)).flatMap((f) => (claims[f] ?? []).filter((x) => read.has(x.split("=")[0]!)).flatMap((x) => [`--${f}`, x])),
    missed: sources.map((s) => s.source).filter((s) => !read.has(s)),
  };
}
const SOURCES = "Sources this run: ";
/** Why this phase must not start its model now, or null. */
export function syncHold(root: string, provider: string, phase: SyncPhase, now: number): { reason: string; until: string } | null {
  const limit = providerPausedUntil(root, provider), pace = readPace(root)[phase]?.next_at ?? 0;
  const until = Math.max(limit, pace);
  return until > now ? { reason: limit > now ? "provider_pause" : "quiet", until: new Date(until).toISOString() } : null;
}

/** The phase's own runner (`sync_mention`), else `sync`, else `batch`. */
export const syncCommand = (cfg: Record<string, any>, phase: SyncPhase): string[] =>
  commandFor(cfg, [`sync_${phase}`, "sync"].find((k) => cfg.worker_commands?.[k]) ?? "batch");
const seenPath = (path: string) => join(dirname(path), "task_sync_seen");
/** Long enough to outlast the collectors' overlap and a day-wide search window. */
const SEEN_MS = 3 * 86_400_000;
const upsertArgs = (path: string, args: string[], env: Record<string, string>, items: unknown[] = []): number => Bun.spawnSync([process.execPath, import.meta.path, "upsert", ...args],
  { env: { ...process.env, TASK_LEDGER: path, ...env }, stdin: Buffer.from(items.map((i) => JSON.stringify(i)).join("\n")), stdout: "inherit", stderr: "inherit" }).exitCode ?? 1;

/** Argv for a judgment: no user config, so no MCP servers, and nothing it can write. */
export const sealed = (argv: string[]): string[] => {
  const i = argv.indexOf("exec") + 1, flags = ["--ignore-user-config", "--ephemeral", "--sandbox", "read-only", ...(argv.includes("--skip-git-repo-check") ? [] : ["--skip-git-repo-check"])];
  return [...argv.slice(0, i), ...flags, ...argv.slice(i)];
};

/** Collects the sources that have a collector. Returns the exit code. */
async function scriptedSync(path: string, phase: SyncPhase, command: string[], sources: (SourceDef & { collect: Collector })[]): Promise<number> {
  const started = new Date().toISOString(), root = dirname(path), provider = runnerFor(command).name;
  const plans = collectPlans(path, sources, Date.now(), phase).map((p) => ({ ...p, collect: sources.find((s) => s.name === p.source)!.collect }));
  if (!plans.length) return 0;
  const seen = store.map<string>(seenPath(path)), tasks = new Map(readTasks(path).map((r) => [r.id, r])), excluded = scopeFilter();
  let mcp: Promise<Mcp> | undefined;
  const io = (p: SourcePlan): CollectIo => ({
    call: async (tool, args) => (await (mcp ??= openMcp(codexBinary(command)!))).call(p.mcp, tool, args),
    me: p.source === "slack" ? slackSelfIds() : [],
    myName: [...selfAuthors()][0],
    excluded,
    seen: (key) => key in seen,
    known: (url) => tasks.get(idFromUrl(url) ?? ""),
  });
  const results = await collectSources(plans, io);
  (await mcp?.catch(() => undefined))?.close();
  const memory = (() => { try { return readFileSync(join(root, "logs/decision-memory.md"), "utf8"); } catch { return ""; } })();
  let code = 0, limited = 0;
  for (const { source, collected, error } of results) {
    if (!collected) { console.error(`error: ${phase} sync of ${source}: ${error}`); code = 1; continue; }
    const items = await judgeItems(collected.items, memory, async (prompt) => {
      const run = Bun.spawn(sealed(oneShot(command, prompt, BATCH)), { cwd: tmpdir(), stdin: "ignore", stdout: "pipe", stderr: "ignore" });
      const out = await new Response(run.stdout).text();
      limited ||= rateLimitUntil(out, Date.now(), provider) ?? 0;
      return out;
    }, (i, why) => console.log(`skip\tnot_a_task\t${i.url}\t${i.title}\t${why}`));
    // At the usage limit nothing was judged: keep the cursor, and the next run collects the same range.
    if (limited) { pauseProvider(root, provider, limited, "provider_rate_limit"); return 1; }
    const stored = items.map(({ judge: _, seen: __, must: ___, ...i }: CollectedItem) => ({ source, ...i }));
    if (stored.length && upsertArgs(path, [], phase === "keyword" ? { TASK_SYNC_PHASE: phase } : {}, stored)) { code = 1; continue; }
    store.updateMap<string>(seenPath(path), (m) => ({
      ...Object.fromEntries(Object.entries(m).filter(([, at]) => Date.parse(at) > Date.now() - SEEN_MS)),
      ...Object.fromEntries(collected.items.flatMap((i) => i.seen ?? []).map((k) => [k, started])),
    }));
    const plan = plans.find((p) => p.source === source)!;
    const args = phase === "keyword"
      ? ["--keywords-searched", `${source}=${JSON.stringify(plan.keywords.map((k) => k.q))}`]
      : ["--recent-covered-until", `${source}=${started}`, ...(phase === "main" ? ["--covered-until", `${source}=${started}`] : []), ...(collected.ended?.length ? ["--ended", `${source}=${JSON.stringify(collected.ended)}`] : [])];
    if (upsertArgs(path, ["--collected", source, ...args], {})) code = 1;
    console.log(JSON.stringify({ event: "TASK_SYNC_COLLECTED", phase, source, found: collected.items.length, stored: stored.length, ms: Date.now() - Date.parse(started) }));
  }
  return code;
}

async function sync(path: string, phases: SyncPhase[] = ["main", "keyword"]): Promise<number> {
  // Work tools are reachable only through the worker's MCP connectors; the skill pipes results into `upsert`.
  // Main first, so a thread that involves me is recorded without `via` before a keyword hit could see it.
  let code = 0;
  const cfg = localConfig();
  for (const phase of phases) {
    const command = syncCommand(cfg, phase), provider = runnerFor(command).name;
    const hold = syncHold(dirname(path), provider, phase, Date.now());
    if (hold) {
      console.log(JSON.stringify({ event: "TASK_SYNC_HELD", phase, ...hold }));
      continue;
    }
    const before = inboxKey(readTasks(path)), sources = enabledSources(), scripted: (SourceDef & { collect: Collector })[] = [];
    if (codexBinary(command)) for (const s of sources) { const collect = await collectorOf(s.path); if (collect) scripted.push({ ...s, collect }); }
    const failed = await scriptedSync(path, phase, command, scripted);
    code ||= failed;
    const prompt = syncPrompt(path, sources.filter((s) => !scripted.some((x) => x.name === s.name)), Date.now(), phase);
    if (!prompt) {
      if (!failed) writePace(dirname(path), phase, nextPace(readPace(dirname(path))[phase], inboxKey(readTasks(path)) !== before, Date.now(), phase));
      continue;
    }
    store.updateMap<Claims>(claimsPath(path), (m) => ({ ...m, [phase]: {} }));
    const marks = { TASK_LEDGER: path, TASK_SYNC_PHASE: phase, ...stateEnv(STATE_ROOT) }, env = { ...process.env, ...marks };
    const r = Bun.spawnSync(runnerFor(command).shellEnv(oneShot(command, prompt, BATCH), marks), { cwd: CODE_ROOT, stdio: ["ignore", "pipe", "inherit"], env });
    const output = r.stdout.toString();
    writeFileSync(1, output);
    code ||= r.exitCode ?? 1;
    const limited = rateLimitUntil(output, Date.now(), provider);
    if (limited) pauseProvider(dirname(path), provider, limited, "provider_rate_limit");
    else if (r.exitCode === 0) {
      const { args, missed } = backedClaims(store.map<Claims>(claimsPath(path))[phase] ?? {}, JSON.parse(prompt.slice(prompt.indexOf(SOURCES) + SOURCES.length)), output, phase);
      if (args.length) {
        const { TASK_SYNC_PHASE: _, ...rest } = env;
        code ||= Bun.spawnSync([process.execPath, import.meta.path, "upsert", ...args], { env: rest, stdio: ["ignore", "inherit", "inherit"] }).exitCode ?? 1;
      }
      if (missed.length) {
        console.error(`error: ${phase} sync did not collect ${missed.join(", ")}`);
        code ||= 1;
      }
      writePace(dirname(path), phase, nextPace(readPace(dirname(path))[phase], inboxKey(readTasks(path)) !== before, Date.now(), phase));
    }
  }
  settleFromLedger(path);
  closeStale(path);
  return code;
}

export function closeStale(path: string): void {
  withLedgerLock(path, () => {
    const { rows, released } = releaseUnasked(readTasks(path), storedAsked(path));
    if (released.length) writeTasks(path, rows);
    for (const id of released) console.log(`reply-released\t${id}`);
  });
  withLedgerLock(path, () => {
    const rows = readTasks(path), ids = new Set(quietRechecks(inScope(rows, Date.now(), true)));
    if (!ids.size) return;
    const at = new Date().toISOString();
    writeTasks(path, rows.map((r) => (ids.has(r.id) ? restartRecheck(r, at) : r)));
    for (const id of ids) console.log(`quiet-recheck\t${id}`);
  });
}

function withLinks(r: TaskRow, add: string[] | undefined): Partial<TaskRow> {
  if (!add?.length) return {};
  for (const u of add) if (!/^https:\/\//.test(u)) throw new Error(`--link must be a URL: ${u}`);
  return { links: [...new Set([...(r.links ?? []), ...add])] };
}

/** Someone asked me there, so they are owed a reply in their own thread (Group.lean `conversation`). A thread read without any ask of me owes none. */
export const owesReply = (r: TaskRow, asked: Asked = () => undefined): boolean => asked(r.id) !== false && !sourceOf(r.id)?.record && !r.via && !r.for && r.source !== "host-resource";
/** The primary's record covers its linked members (Group.lean `group`): a conversation waits on the outcome and owes a reply; anything else closes. */
export function settleMembers(rows: TaskRow[], id: string, now: string, asked?: Asked, covered?: Set<string>): TaskRow[] {
  const g = groups(rows).get(id);
  if (!g || g.primary !== id || !g.members.length) return rows;
  const ms = new Set(g.members);
  const follow = new Date(Date.parse(now) + FOLLOW_UP_MS).toISOString();
  return rows.map((r) => {
    if (!ms.has(r.id) || (covered && !covered.has(r.id)) || r.blocked_on || r.wait_for || r.ball === "done" || r.ball === "human" || awaitingReviews(r)) return r;
    if (r.owes && r.ball === "theirs" && Date.parse(r.follow_up_at ?? "") > Date.parse(now)) return r;
    const base = { ...r, question: undefined, options: undefined, answer: undefined };
    return r.owes || owesReply(r, asked)
      ? { ...base, ball: "theirs" as Ball, owes: r.owes ?? { to: id, since: now }, follow_up_at: follow, note: `grouped into ${id}: 結果が出たらこのスレッドへ返信` }
      : { ...base, ball: "done" as Ball, owes: undefined, follow_up_at: undefined, note: `grouped into ${id}` };
  });
}
/** Reply debts recorded in threads where nobody asked me: dropped, and a member that only waited to reply closes. */
export function releaseUnasked(rows: TaskRow[], asked: Asked): { rows: TaskRow[]; released: string[] } {
  const released = rows.filter((r) => r.owes && asked(r.id) === false).map((r) => r.id), ids = new Set(released);
  const blocked = blockedPrimaries(rows);
  const next = rows.map((r) => !ids.has(r.id) ? r : { ...r, owes: undefined, ...(r.ball === "theirs" && !r.wait_for && !awaitingReviews(r) && !blocked.has(r.id) ? { ball: "done" as Ball, follow_up_at: undefined, note: `自分への依頼がないスレッドなので返信不要（grouped into ${r.owes!.to}）` } : {}) });
  return { rows: next, released };
}
/** The exit probe and explicit check use the same completion predicate. */
function checkResult(rows: TaskRow[], id: string, now: number) {
  const r = rows.find((x) => x.id === id);
  const g = groups(rows).get(id);
  const members = new Set(g?.primary === id ? g.members : []);
  const pending = rows.some((m) => members.has(m.id) && !m.blocked_on &&
    (m.ball === "triage" || memberDue(m, now)));
  // A scheduled wait can end this run even when it still blocks a new done record.
  const ok = settled(r) && !pending && !(r && needsRead(r, now)) &&
    !(r?.ball === "theirs" && !r.blocked_on && (r.follow_up_at ? Date.parse(r.follow_up_at) <= now : !!r.wait_for));
  return { ok, ball: r?.ball ?? "missing" };
}

function evaluateGroup(path: string, id: string, seen?: string) {
  return withLedgerLock(path, () => {
    const rows = readTasks(path);
    const i = rows.findIndex((r) => r.id === id);
    const now = Date.now(), at = new Date(now).toISOString();
    if (i < 0) return checkResult(rows, id, now);
    requireSeen(rows, id, seen);
    const r = rows[i]!;
    const g = groups(rows).get(id);
    const read = new Set([id, ...(g?.primary === id && !r.blocked_on ? g.members : [])]);
    let advanced = false;
    for (const [j, m] of rows.entries()) {
      if (!read.has(m.id) || !recheckDue(m, now)) continue;
      rows[j] = restartRecheck(m, at);
      advanced = true;
    }
    const next = settled(rows[i]) && !r.blocked_on ? settleMembers(rows, id, at, storedAsked(path)) : rows;
    if (advanced || next.some((m, j) => m !== rows[j])) writeTasks(path, next);
    return checkResult(next, id, now);
  });
}
/** Closing guards (Group.lean GR3 / GR4): an owed member closes only by `reply`, the primary only after every reply. */
export function closeBlocker(rows: TaskRow[], id: string): string | null {
  const r = rows.find((x) => x.id === id);
  if (r?.wait_for) return id + " is awaiting " + r.wait_for + " evidence";
  if (r && awaitingReviews(r)) return `${id} is awaiting review ledger verdicts`;
  if (r?.owes) return `${id} owes a reply in its thread: use \`reply ${id} --url <permalink> (--pr <merged PR> | --note <resolution evidence>)\``;
  const g = groups(rows).get(id);
  if (g?.primary === id) {
    for (const m of rows) {
      if (!g.members.includes(m.id)) continue;
      if (m.wait_for) return m.id + " is awaiting " + m.wait_for + " evidence";
      if (awaitingReviews(m)) return m.id + " is awaiting review ledger verdicts";
      if (m.ball === "human") return m.id + " has an outstanding question or answer";
      if (m.ball === "triage" || m.ball === "mine") return m.id + " still needs work";
    }
  }
  const owed = g && g.primary === id ? g.members.filter((m) => rows.find((x) => x.id === m)?.owes) : [];
  return owed.length ? `members still owed a reply: ${owed.join(",")}` : null;
}
/** Group.lean `reply`: the permalink is in the member's own thread and every PR that answered it is merged (GitHub, read live). */
export function applyReply(r: TaskRow, url: string, input: string[], merged: (pr: string) => boolean, now: string, note?: string): TaskRow {
  if (r.ball === "human") throw new Error(r.id + " has an outstanding question or answer");
  if (!r.owes) throw new Error(`${r.id} owes no reply`);
  if (awaitingReviews(r)) throw new Error(`${r.id} is awaiting review ledger verdicts`);
  if (idFromUrl(url) !== r.id) throw new Error(`--url must be a message in ${r.id}'s thread: ${url}`);
  const prs = prUrls(input);
  if (input.some((pr) => !prUrls([pr]).length)) throw new Error("--pr must be a GitHub pull request URL");
  const evidence = note?.trim();
  if (r.wait_for && !evidence) throw new Error("--note must document " + r.wait_for + " evidence");
  if (!prs.length && !evidence) throw new Error("--note must describe how the request was resolved without a PR");
  const open = prs.filter((u) => !merged(u));
  if (open.length) throw new Error(`not merged yet: ${open.join(",")}`);
  return { ...r, ball: "done", owes: undefined, wait_for: undefined, follow_up_at: undefined, replied: { url, at: now, prs, ...(evidence ? { note: evidence } : {}) }, links: [...new Set([...(r.links ?? []), ...prs])], note: `返信済み: ${url}` };
}
/** A linked conversation is owed a reply even when its ticket closed before settling it; otherwise `record` asks for a reply that `reply` refuses. */
export function withDebt(rows: TaskRow[], r: TaskRow, now: string, asked?: Asked): TaskRow {
  const primary = groups(rows).get(r.id)?.primary;
  return r.owes || r.ball === "done" || !primary || primary === r.id || !owesReply(r, asked) ? r : { ...r, owes: { to: primary, since: now } };
}
/** Canonical API path of a GitHub Issue URL; null for PRs and anything else. */
export function issuePath(url: string): string | null {
  const m = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/issues\/(\d+)(?:[/?#]|$)/.exec(url);
  return m ? `repos/${m[1]}/${m[2]}/issues/${m[3]}` : null;
}
/** Open tasks no sync can update: their source has no connector. Host alerts are kept current by host-health. */
export function unsourcedTasks(rows: TaskRow[], sources = sourceNames()): TaskRow[] {
  return rows.filter((r) => r.ball !== "done" && r.source !== "host-resource" && !sources.includes(r.source));
}
/** Close every task whose origin (GitHub Issue, ticket) has ended. The usual closing guards hold; an answer a worker has not consumed stays with it. */
export function closeEnded(rows: TaskRow[], ended: (r: TaskRow) => boolean, note: string, now: string): { rows: TaskRow[]; done: string[]; held: { id: string; why: string }[] } {
  const next = [...rows], done: string[] = [];
  const candidates = () => next.filter((r) => r.ball !== "done" && ended(r));
  const blocker = (r: TaskRow) => (answeredQuestion(r) ? r.id + " has an answer to act on" : closeBlocker(next, r.id));
  // Closing a linked member can release its primary, so repeat until nothing moves.
  for (let r: TaskRow | undefined; (r = candidates().find((x) => !blocker(x))); ) {
    next[next.indexOf(r)] = { ...r, ball: "done", blocked_on: undefined, follow_up_at: undefined, question: undefined, question_id: undefined, asked_at: undefined, options: undefined, answer: undefined, note: `${note}: ${r.url}`, synced_at: now };
    done.push(r.id);
  }
  return { rows: next, done, held: candidates().map((r) => ({ id: r.id, why: blocker(r)! })) };
}
export const closeIssueTasks = (rows: TaskRow[], closed: Set<string>, now: string) =>
  closeEnded(rows, (r) => closed.has(issuePath(r.url) ?? ""), "元の Issue が close 済み", now);
/** Live Issue state; null when it cannot be read, which never closes a task. */
const ghIssueState = (path: string): string | null => {
  const x = exec([process.env.REVIEWCTL_GH || (localConfig().gh_path ?? "gh"), "api", path, "--jq", ".state"], { timeoutMs: 30_000 });
  if (x.code !== 0) console.error(`issue-unreadable\t${path}\t${x.stderr.trim()}`);
  return x.code === 0 ? x.stdout.trim() : null;
};
/** Agent-free sync (the issue-sync job): follow Issue closes and report tasks whose source has no connector. */
export function syncIssues(path: string, state: (path: string) => string | null = ghIssueState): number {
  const open = readTasks(path).filter((r) => r.ball !== "done");
  const states = new Map([...new Set(open.flatMap((r) => issuePath(r.url) ?? []))].map((p) => [p, state(p)]));
  const closed = new Set([...states].filter(([, s]) => s === "closed").map(([p]) => p));
  if (closed.size) withLedgerLock(path, () => {
    const { rows, done, held } = closeIssueTasks(readTasks(path), closed, new Date().toISOString());
    if (done.length) writeTasks(path, rows);
    for (const id of done) console.log(`issue-closed\t${id}`);
    for (const h of held) console.error(`issue-close-held\t${h.id}\t${h.why}`);
  });
  for (const r of unsourcedTasks(readTasks(path))) console.error(`source-missing\t${r.id}\t${r.source}\t${r.synced_at}`);
  return [...states.values()].includes(null) ? 1 : 0;
}

const ghMerged = (pr: string): boolean => {
  const x = Bun.spawnSync(["gh", "pr", "view", pr, "--json", "state", "-q", ".state"], { stdout: "pipe", stderr: "inherit" });
  return x.exitCode === 0 && x.stdout.toString().trim() === "MERGED";
};

export type PrState = { url: string; state: string; merged_at?: string; review?: string };
/** Live state of every PR the request names, so a follow-up is judged on the PR rather than on a silent thread. */
export function prStates(rows: Pick<TaskRow, "prs" | "links" | "reviews">[], view: (pr: string) => PrState): PrState[] {
  return [...new Set(rows.flatMap((r) => prUrls([...(r.prs ?? []), ...(r.links ?? []), ...(r.reviews ?? [])])))].map(view);
}
const ghPrState = (url: string): PrState => {
  const x = Bun.spawnSync(["gh", "pr", "view", url, "--json", "state,mergedAt,reviewDecision"], { stdout: "pipe", stderr: "inherit" });
  if (x.exitCode !== 0) return { url, state: "UNREADABLE" };
  const d = JSON.parse(x.stdout.toString()) as { state: string; mergedAt?: string | null; reviewDecision?: string };
  return { url, state: d.state, ...(d.mergedAt ? { merged_at: d.mergedAt } : {}), ...(d.reviewDecision ? { review: d.reviewDecision } : {}) };
};

if (import.meta.main) {
  const { values: v, positionals: p } = parseArgs({
    allowPositionals: true,
    options: {
      ledger: { type: "string", default: process.env.TASK_LEDGER ?? TASK_LEDGER },
      ball: { type: "string" },
      "follow-up": { type: "string" },
      "wait-for": { type: "string" },
      note: { type: "string" },
      reason: { type: "string" },
      option: { type: "string", multiple: true },
      choice: { type: "string" },
      custom: { type: "boolean", default: false },
      collected: { type: "string", multiple: true },
      "covered-until": { type: "string", multiple: true },
      "recent-covered-until": { type: "string", multiple: true },
      "keywords-searched": { type: "string", multiple: true },
      ended: { type: "string", multiple: true },
      axis: { type: "string" },
      title: { type: "string" },
      link: { type: "string", multiple: true },
      "no-recommend": { type: "string" },
      kind: { type: "string" },
      "monthly-usd": { type: "string" },
      "plan-search": { type: "string" },
      phase: { type: "string" },
      url: { type: "string" },
      pr: { type: "string", multiple: true },
      asked: { type: "string" },
      "blocked-on": { type: "string" },
      seen: { type: "string" },
      "verify-only": { type: "boolean" },
    },
  });
  const path = v.ledger!;
  const [cmd = "list", id] = p;
  const need = ["record", "dispatch", "check", "decide", "show", "link", "reply", "review"];
  if (!["sync", "sync-issues", "upsert", "list", ...need].includes(cmd) || (need.includes(cmd) && !id)) {
    console.error("usage: tasks.ts {sync|sync-issues|upsert [--collected SOURCE]... [--covered-until SOURCE=ISO]... [--recent-covered-until SOURCE=ISO]... [--keywords-searched SOURCE=JSON]... [--ended SOURCE=JSON]... <ITEMS|list|show ID|record ID --ball B [--follow-up ISO] [--wait-for ci|apply|merge] [--blocked-on SOURCE] [--axis A] [--title T] [--link URL]...|link ID URL... [--note T]|dispatch ID --reason T [--option T]... [--no-recommend WHY] --kind cost|irreversible|policy|auth|others --plan-search ID [--monthly-usd N]|decide ID --choice T|check ID [--verify-only|--seen VERSION]|reply ID --url PERMALINK (--pr URL... | --note EVIDENCE)|review ID --pr URL...}");
    process.exit(2);
  }
  if (v["verify-only"] && cmd !== "check") throw new Error("--verify-only requires check");
  if (cmd === "sync" && process.env.TASK_SYNC_PHASE) throw new Error("this is the sync run: collect with the MCP tools and pipe the items into `tasks.ts upsert`");
  if (cmd === "sync") process.exit(await sync(path, v.phase === "mention" ? ["mention"] : ["main", "keyword"]));
  if (cmd === "sync-issues") process.exit(syncIssues(path));
  if (cmd === "upsert") {
    const now = new Date().toISOString();
    const lines = (await Bun.stdin.text()).split("\n").filter((l) => l.trim());
    // `via` comes only from the run that spawned this upsert; whatever the model wrote is dropped.
    const via = process.env.TASK_SYNC_PHASE === "keyword" ? ("keyword" as const) : undefined;
    const self = selfAuthors();
    const incoming = lines.map((l) => ({ ...validate({ ...JSON.parse(l), via: undefined }), via })).filter((i) => !excludedScope(i.id)) // all-or-nothing
      .map((i) => ({ ...i, activity: counterpartActivity(i.activity, i.thread, i.source === "slack" ? selfNamesIn(i.thread, self, slackSelfIds()) : self) }))
      .map((i) => (i.source === "slack" && !i.via && !i.for && unansweredAsk(i.thread, self, slackSelfIds()) ? { ...i, axis: "respond" as const, ball: "theirs" as const } : i));
    // Searches can ignore their filters (Codex's Slack search returned every channel for `<@me>`): only threads that involve me become tasks.
    const ids = slackInvolvedIds(), alerts = new Set([...sourceAlertChannels("slack"), ...sourceList("slack", "own_channels")]);
    for (const i of incoming) if (i.source === "slack" && !i.via) i.involved = slackInvolved(i.id, i.thread, ids, alerts, self);
    const known = new Set(readTasks(path).map((r) => r.id));
    for (const i of incoming) if (i.involved === false && !known.has(i.id)) console.error(`skip\tnot_involved\t${i.id}`);
    const db = store.dbFor(path);
    for (const i of incoming) if (i.thread) upsertThread(db, { url: i.url, id: i.id, messages: i.thread, activity: i.activity }, now);
    const { rows, changed } = withLedgerLock(path, () => {
      const rows = readTasks(path), have = new Set(rows.map((r) => r.id)), prev = new Map(rows.map((r) => [r.id, r]));
      const m = merge(rows, incoming.filter((i) => i.involved !== false || have.has(i.id)).map(({ thread, ...i }) => ({ ...i, activity: ownEditCapped(i.activity, !!thread?.some((m) => m.at), prev.get(i.id)) })), now);
      writeTasks(path, m.rows);
      return m;
    });
    for (const c of changed) console.log(`changed\t${c}`);
    const names = new Set(loadSources().map((s) => s.name));
    const phase = process.env.TASK_SYNC_PHASE;
    if (phase) {
      for (const f of CURSOR_FLAGS) for (const x of v[f] ?? []) if (!names.has(x.split("=")[0]!)) throw new Error(`--${f} needs a known source: ${x}`);
      store.updateMap<Claims>(claimsPath(path), (m) => ({ ...m, [phase]: Object.fromEntries(CURSOR_FLAGS.map((f) => [f, [...new Set([...(m[phase]?.[f] ?? []), ...(v[f] ?? [])])]])) }));
      process.exit(0);
    }
    const pair = (flag: string, x: string): [string, string] => {
      const i = x.indexOf("=");
      if (i < 1 || !names.has(x.slice(0, i))) throw new Error(`--${flag} must be SOURCE=VALUE with a known source: ${x}`);
      return [x.slice(0, i), x.slice(i + 1)];
    };
    for (const x of v["keywords-searched"] ?? []) {
      const [src, raw] = pair("keywords-searched", x);
      const ks = JSON.parse(raw);
      if (!Array.isArray(ks) || ks.some((k) => typeof k !== "string")) throw new Error("--keywords-searched must be SOURCE=<JSON array of strings>");
      markKeywords(path, src, ks);
    }
    for (const x of v.ended ?? []) {
      const [src, raw] = pair("ended", x);
      const keys = JSON.parse(raw);
      if (!loadSources().find((s) => s.name === src)?.record) throw new Error(`--ended needs a system of record: ${src}`);
      if (!Array.isArray(keys) || keys.some((k) => typeof k !== "string")) throw new Error("--ended must be SOURCE=<JSON array of strings>");
      const ids = new Set(keys.map((k) => `${src}:${k}`));
      withLedgerLock(path, () => {
        const { rows, done, held } = closeEnded(readTasks(path), (r) => ids.has(r.id), "元のチケットが完了済み", now);
        if (done.length) writeTasks(path, rows);
        for (const id of done) console.log(`ended\t${id}`);
        for (const h of held) console.error(`ended-held\t${h.id}\t${h.why}`);
      });
    }
    for (const x of v["recent-covered-until"] ?? []) {
      const [src, at] = pair("recent-covered-until", x);
      console.log(`${src}-recent-covered-until\t${advance(path, at, Date.now(), src, "recent")}`);
    }
    for (const x of v["covered-until"] ?? []) {
      const [src, at] = pair("covered-until", x);
      console.log(`${src}-covered-until\t${advance(path, at, Date.now(), src, "backfill")}`);
    }
    // A covered window means the worker reached that source's connector, so tasks blocked on it are sent again.
    for (const src of new Set([...(v["covered-until"] ?? []), ...(v["recent-covered-until"] ?? [])].map((x) => x.slice(0, x.indexOf("="))))) {
      const released = withLedgerLock(path, () => {
        const rows = readTasks(path), ids = releaseBlocked(rows, src, [...names]);
        if (ids.length) writeTasks(path, rows);
        return ids;
      });
      for (const r of released) console.log(`released\t${r}`);
    }
    process.exit(0);
  }
  if (cmd === "list") {
    // The ignore reason (or "-") shows what the inbox drops and why.
    const cp = ignoredCounterparts(), excluded = scopeFilter(), days = staleDays(), now = Date.now();
    for (const r of readTasks(path)) console.log([r.blocked_on ? `blocked:${r.blocked_on.source}` : r.ball, r.axis, ignoreReason(r, cp, excluded, days, now) ?? "-", r.id, r.url, r.title].join("\t"));
    process.exit(0);
  }
  if (cmd === "show") {
    const rows = readTasks(path);
    const r = rows.find((r) => r.id === id);
    const g = groups(rows).get(id!);
    // The group is the unit of work: show the primary and every linked member.
    const members = g ? [g.primary, ...g.members].filter((m) => m !== id).map((m) => rows.find((x) => x.id === m)!) : [];
    console.log(JSON.stringify(r ? { ...r, version: groupVersion(rows, id!), pr_states: prStates([r, ...members], ghPrState), group: g && { primary: g.primary, members } } : null, null, 1));
    process.exit(r ? 0 : 1);
  }
  if (cmd === "record") {
    const ball = v.ball as Ball;
    if (!BALLS.includes(ball) || ball === "human" || ball === "triage") throw new Error("--ball must be mine|theirs|done (use dispatch for human)");
    if (ball === "done" && !v.note?.trim()) throw new Error("record done requires --note with resolution evidence or a reason for ending the task");
    const axis = v.axis as Axis | undefined;
    if (axis && !["review", "respond"].includes(axis)) throw new Error("--axis must be review|respond");
    const wait = v["wait-for"];
    if (wait !== undefined && (ball !== "theirs" || (wait !== "ci" && wait !== "apply" && wait !== "merge")))
      throw new Error("--wait-for requires --ball theirs and ci|apply|merge");
    const fu = v["follow-up"];
    if (fu && Number.isNaN(Date.parse(fu))) throw new Error("--follow-up must be ISO 8601");
    if (ball === "theirs" && !fu) throw new Error("--follow-up is required when the ball is theirs");
    const sources = sourceNames(), named = blockedSource(v.note, "", sources);
    // A wait on the counterpart stands even when the note adds that some other tool was missing.
    if (ball !== "done" && (v["blocked-on"] || (named !== null && (ball === "mine" || !named || sources.includes(named))))) {
      const r = update(path, id!, (r) => ({ ...r, ...blockedPatch(r, v.note, v["blocked-on"])!, recorded_at: new Date().toISOString() }), { seen: v.seen });
      console.log(`blocked\t${id}\t${r.blocked_on!.source}`);
      process.exit(0);
    }
    update(path, id!, (r) => {
      if (r.wait_for && r.wait_for !== wait && !v.note?.trim()) throw new Error("--note must document " + r.wait_for + " evidence");
      return { ...r, ...(axis ? { axis } : {}), ...(v.title ? { title: v.title.slice(0, 200) } : {}), ...withLinks(r, v.link), ball,
      wait_for: wait, ...(ball === "theirs" && !wait ? backoffFollowUp(r, fu!) : { follow_up_at: fu, followed_activity: undefined, follow_ups: undefined }),
      note: v.note ?? r.note, question: undefined, question_id: undefined, asked_at: undefined, options: undefined, answer: undefined, recorded_at: new Date().toISOString() };
    }, { seen: v.seen, cover: true, closing: ball === "done" });
    console.log(`recorded\t${id}\t${ball}`);
    process.exit(0);
  }
  if (cmd === "review") {
    const prs = prUrls(v.pr ?? []);
    if (!prs.length) throw new Error("--pr is required: the PRs you judged part of my conversation");
    const asked = (v.asked ?? "").trim();
    if (!asked) throw new Error("--asked is required: quote the message that asks me (by name or in my own exchange) for this review");
    update(path, id!, (r) => {
      if (!canRequestReview(r)) throw new Error("review requires an active task of your own; record an answer before handing off");
      return { ...r, review_asks: [...new Set([...(r.review_asks ?? []), ...prs])], review_asked_by: asked };
    }, { seen: v.seen });
    intakeFromTasks(path, id);
    process.exit(0);
  }
  if (cmd === "link") {
    const r = update(path, id!, (r) => ({ ...r, ...withLinks(r, p.slice(2)) }));
    const g = groups(readTasks(path)).get(id!)!;
    console.log(`linked\t${id}\t${(r.links ?? []).length}\tprimary=${g.primary}\tmembers=${g.members.join(",")}`);
    process.exit(0);
  }
  if (cmd === "dispatch") {
    if (!v.reason) throw new Error("--reason is required");
    const cur = readTasks(path).find((r) => r.id === id);
    if (cur && blockedPatch(cur, v.reason)) {
      const r = update(path, id!, (r) => ({ ...r, ...blockedPatch(r, v.reason)! }), { seen: v.seen });
      console.log(`blocked\t${id}\t${r.blocked_on!.source}`);
      process.exit(0);
    }
    checkWatchedOptions(cur ?? {}, v.option ?? []);
    if (!cur?.for) requireRecommendation(v.option ?? [], v["no-recommend"]);
    const question = cur?.for ? v.reason : gate(id!, v.reason, { kind: v.kind, monthlyUsd: v["monthly-usd"], planSearch: v["plan-search"] });
    update(path, id!, (r) => dispatchQuestion({ ...r, ...withLinks(r, v.link) }, question, v.option ?? [], new Date().toISOString()), { seen: v.seen, cover: true });
    console.log(`dispatched\t${id}`);
    process.exit(0);
  }
  if (cmd === "reply") {
    if (!v.url) throw new Error("--url is required: the permalink of the posted reply");
    const now = new Date().toISOString();
    update(path, id!, (r) => applyReply(withDebt(readTasks(path), r, now, storedAsked(path)), v.url!, v.pr ?? [], ghMerged, now, v.note), { seen: v.seen });
    console.log(`replied\t${id}`);
    process.exit(0);
  }
  if (cmd === "decide") {
    decideTask(path, id!, v.choice ?? "", v.custom);
    console.log(`decided\t${id}`);
    process.exit(0);
  }
  const { ok, ball } = v["verify-only"]
    ? checkResult(store.snapshot<TaskRow>(path), id!, Date.now())
    : evaluateGroup(path, id!, v.seen);
  console.log(`${ok ? "done" : "still-mine"}\t${id}\t${ball}`);
  process.exit(ok ? 0 : 1);
}

/** Board card: review axis reads like a review request, respond axis like an own PR (same columns, no new panel). */
export function taskCards(all: TaskRow[]) {
  const rows = inScope(all);
  const gs = groups(rows);
  return rows.filter((r) => isPrimary(gs, r.id)).map((r) => {
    const n = gs.get(r.id)!.members.length;
    const c = taskCard(r);
    return n ? { ...c, action: [c.action, `+${n} linked`].filter(Boolean).join(" · ") } : c;
  });
}
/** One request, one card: a task tied to a PR that has its own card shows on that PR card, not as a second one. */
export function foldTaskCards<P extends { url: string; action: string | null }, T extends { id: string }>(prCards: P[], tasks: T[], rows: TaskRow[]): T[] {
  const byUrl = new Map(prCards.map((c) => [c.url, c]));
  const byId = new Map(rows.map((r) => [r.id, r]));
  const gs = groups(inScope(rows));
  return tasks.filter((t) => {
    const ids = [t.id, ...(gs.get(t.id)?.members ?? [])];
    const urls = ids.flatMap((id) => [...(byId.get(id)?.reviews ?? []), ...(byId.get(id)?.links ?? [])]);
    const pr = urls.map((u) => byUrl.get(u)).find(Boolean);
    if (!pr) return true;
    const r = byId.get(t.id)!;
    const note = `${r.source}: ${r.counterpart}`;
    if (!pr.action?.includes(note)) pr.action = [pr.action, note].filter(Boolean).join(" · ");
    return false;
  });
}
export function taskCard(r: TaskRow) {
  const review = r.axis === "review";
  const status =
    r.ball === "done" ? "completed"
    : r.ball === "human" ? "human_required"
    : r.ball === "triage" ? "queued"
    : review ? (r.ball === "mine" ? "queued" : "reviewing")
    : r.ball === "mine" ? "mine_changes_requested" : "mine_review_requested";
  const ref = cardRef(r.id);
  return {
    kind: review ? ("review" as const) : ("authored" as const),
    url: r.url,
    repository: ref.repository,
    pr_number: ref.number,
    status,
    priority: null,
    title: r.title,
    author: null,
    action: [r.for ? `for ${r.for}` : null, r.counterpart, r.follow_up_at && r.ball === "theirs" ? `follow-up ${r.follow_up_at.slice(5, 16)}` : null].filter(Boolean).join(" · ") || null,
    last_error: unsourcedTasks([r]).length ? `connector がないため同期されません: ${r.source}` : null,
    updated_at: r.synced_at,
    added_at: r.intake_at,
    approved_at: null,
    changes_requested_at: null,
    merged_at: null,
    completed_at: r.ball === "done" ? r.synced_at : null,
    id: r.id,
  };
}
