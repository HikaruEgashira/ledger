#!/usr/bin/env bun
// Slack DM is the decide channel: only pending decisions are posted there, and the user's thread reply is the answer.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { AUTHORED_LEDGER, decide, pendingDecisions, readAuthored, readDecisions, readDispatched } from "./authored-prs.ts";
import { decideTask, pendingTasks, readTasks, TASK_LEDGER } from "./tasks.ts";
import { localConfig } from "./lib/org.ts";
import { oneShot, workerCommand } from "./lib/worker.ts";

const ROOT = resolve(import.meta.dir, "../..");
export const SKILL = "skills/decide-dm/SKILL.md";
const STATE = join(ROOT, "logs", "decide-dm.json");

export interface Open {
  key: string; // stable per question: a new question (new head / new dispatch) gets a new key
  kind: "authored" | "task";
  ref: string;
  url: string;
  title: string;
  question: string;
  options: string[];
  /** Source state fingerprint (task activity / PR updatedAt+reason); a change is a status update for the thread. */
  version: string;
}
export interface Posted {
  channel: string;
  ts: string;
  at: string;
  /** ts of the latest user reply already handled (answered or a question replied to). */
  handled?: string;
  /** version last reported in the thread (set at post time and after each update). */
  seen?: string;
  /** last reminder time; reminders repeat every REMIND_MS while unanswered. */
  reminded?: string;
}
export type State = Record<string, Posted>;
/** Where each ref's latest decision was asked, so the resumed worker can report back in that thread. */
export type Answered = Record<string, { channel: string; ts: string; choice: string; at: string }>;
const ANSWERED = join(ROOT, "logs", "decide-dm-answered.json");

/** New DMs per run; a backlog drains over several runs instead of flooding the DM at once. */
export const POST_PER_RUN = 5;
/** An unanswered decision is nudged after this long, then again at the same interval. */
export const REMIND_MS = 24 * 3_600_000;

const hash = (s: string) => new Bun.CryptoHasher("sha1").update(s).digest("hex").slice(0, 12);

export function openDecisions(): Open[] {
  const rows = new Map(readAuthored().map((r) => [r.url, r]));
  const taskRows = new Map(readTasks().map((t) => [t.id, t]));
  const authored = pendingDecisions(readAuthored(), readDispatched(), readDecisions())
    .filter((d) => !d.held)
    .map((d) => ({
      key: `authored:${d.url}@${d.head}:${hash(d.asked_at)}`,
      kind: "authored" as const,
      ref: d.url,
      url: d.url,
      title: d.title,
      question: d.question,
      options: d.options,
      version: [rows.get(d.url)?.updated_at ?? "", rows.get(d.url)?.reason ?? ""].join("|"),
    }));
  const tasks = pendingTasks(readTasks())
    .filter((t) => !t.held)
    .map((t) => ({
      key: `task:${t.id}:${hash(t.question)}`,
      kind: "task" as const,
      ref: t.id,
      url: t.url,
      title: t.title,
      question: t.question,
      options: t.options,
      version: taskRows.get(t.id)?.activity ?? "",
    }));
  return [...authored, ...tasks];
}

/** A reply is an option by number or exact text; anything else is a free-text instruction. */
export function parseReply(reply: string, options: string[]): { choice: string; custom: boolean } {
  const r = reply.trim();
  const n = /^(\d+)[.)]?$/.exec(r);
  if (n && Number(n[1]) >= 1 && Number(n[1]) <= options.length) return { choice: options[Number(n[1]) - 1]!, custom: false };
  const exact = options.find((o) => o === r);
  return exact ? { choice: exact, custom: false } : { choice: r, custom: true };
}

export function readState(path = STATE): State {
  try {
    return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  } catch {
    return {};
  }
}
function writeState(state: State, path = STATE): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(state, null, 1));
  renameSync(tmp, path);
}

/** What the DM agent must do this run: post new questions, read replies on posted ones; answered/withdrawn keys drop out. */
type Watched = Open & Posted;
export function plan(
  open: Open[],
  state: State,
  now = Date.now(),
): { post: Open[]; watch: Watched[]; remind: Watched[]; update: (Watched & { from: string })[]; stale: string[] } {
  const keys = new Set(open.map((o) => o.key));
  const watch = open.filter((o) => state[o.key]).map((o) => ({ ...o, ...state[o.key]! }));
  return {
    post: open.filter((o) => !state[o.key]).slice(0, POST_PER_RUN),
    watch,
    remind: watch.filter((w) => now - Date.parse(w.reminded ?? w.at) >= REMIND_MS),
    update: watch.filter((w) => w.seen !== undefined && w.seen !== w.version).map((w) => ({ ...w, from: w.seen! })),
    stale: Object.keys(state).filter((k) => !keys.has(k)),
  };
}

function readAnswered(): Answered {
  try {
    return existsSync(ANSWERED) ? JSON.parse(readFileSync(ANSWERED, "utf8")) : {};
  } catch {
    return {};
  }
}

function answer(key: string, reply: string): string {
  const o = openDecisions().find((x) => x.key === key);
  if (!o) throw new Error(`not pending: ${key}`);
  const { choice, custom } = parseReply(reply, o.options);
  if (o.kind === "authored") {
    const head = /@([0-9a-f]+):/.exec(key)?.[1] ?? "";
    decide(AUTHORED_LEDGER, o.ref, head, choice, custom);
  } else decideTask(TASK_LEDGER, o.ref, choice, custom);
  const posted = readState()[key];
  if (posted) {
    const a = readAnswered();
    a[o.ref] = { channel: posted.channel, ts: posted.ts, choice, at: new Date().toISOString() };
    mkdirSync(dirname(ANSWERED), { recursive: true });
    writeFileSync(ANSWERED, JSON.stringify(a, null, 1));
  }
  return choice;
}

function sync(): number {
  // Unset means the Slack account the worker is signed in as: a DM to oneself still notifies on every device.
  const configured = localConfig().notify_slack_user;
  const user = typeof configured === "string" && configured ? configured : "me (resolve with slack_read_user_profile)";
  const state = readState();
  const p = plan(openDecisions(), state);
  for (const k of p.stale) delete state[k];
  writeState(state);
  if (!p.post.length && !p.watch.length) return 0;
  const prompt = `Read ${SKILL} and follow it exactly once, then exit. DM user: ${user}. Plan: ${JSON.stringify({ post: p.post, watch: p.watch, remind: p.remind, update: p.update })}`;
  // Sonnet: posting, reading replies and answering questions about one decision.
  const r = Bun.spawnSync(oneShot(workerCommand(), prompt, { model: "sonnet", effort: "medium" }), { cwd: ROOT, stdio: ["ignore", "inherit", "inherit"] });
  return r.exitCode ?? 1;
}

if (import.meta.main) {
  const [cmd, key, ...rest] = process.argv.slice(2);
  if (cmd === "sync") process.exit(sync());
  if (cmd === "list") {
    console.log(JSON.stringify(plan(openDecisions(), readState()), null, 1));
    process.exit(0);
  }
  if (cmd === "posted" && key && rest.length === 2) {
    const state = readState();
    const version = openDecisions().find((o) => o.key === key)?.version ?? "";
    state[key] = { channel: rest[0]!, ts: rest[1]!, at: new Date().toISOString(), seen: version };
    writeState(state);
    console.log(`posted\t${key}`);
    process.exit(0);
  }
  if (cmd === "handled" && key && rest.length === 1) {
    const state = readState();
    if (!state[key]) throw new Error(`not posted: ${key}`);
    state[key]!.handled = rest[0]!;
    writeState(state);
    console.log(`handled\t${key}`);
    process.exit(0);
  }
  if ((cmd === "reminded" || cmd === "updated") && key) {
    const state = readState();
    if (!state[key]) throw new Error(`not posted: ${key}`);
    if (cmd === "reminded") state[key]!.reminded = new Date().toISOString();
    else state[key]!.seen = openDecisions().find((o) => o.key === key)?.version ?? state[key]!.seen;
    writeState(state);
    console.log(`${cmd}\t${key}`);
    process.exit(0);
  }
  if (cmd === "thread" && key) {
    // key here is the ref (PR URL or task id); prints the DM thread of its answered decision.
    const t = readAnswered()[key];
    if (t) console.log(`${t.channel}\t${t.ts}\t${t.choice}`);
    process.exit(t ? 0 : 1);
  }
  if (cmd === "answer" && key && rest.length) {
    console.log(`decided\t${key}\t${answer(key, rest.join(" "))}`);
    process.exit(0);
  }
  console.error("usage: decide-dm.ts {sync|list|posted KEY CHANNEL TS|answer KEY REPLY|handled KEY REPLY_TS|reminded KEY|updated KEY|thread REF}");
  process.exit(2);
}
