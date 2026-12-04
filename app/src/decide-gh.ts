#!/usr/bin/env bun
// The human's turn goes out on GitHub only: one notice Issue per open question in notify_repo, answered by an Issue comment.
// ledger holds only the user's own token and GitHub never notifies a user of their own writes, so the notice is written by
// github-actions[bot] through notify_repo's human-turn workflow (.github/workflows/human-turn.yml in that repo).
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { AUTHORED_LEDGER, decide, pendingDecisions, readAuthored, readDecisions, readDispatched } from "./authored-prs.ts";
import { decideTask, pendingTasks, readTasks, TASK_LEDGER } from "./tasks.ts";
import { localConfig } from "./lib/org.ts";
import { exec as run, type Exec } from "./lib/util.ts";

const ROOT = resolve(import.meta.dir, "../..");
const STATE = join(ROOT, "logs", "decide-gh.json");
export const WORKFLOW = "human-turn.yml";
/** A question is due this long after it was first posted; GitHub Mobile numbers expire in about a minute instead. */
export const DUE_MS = 24 * 3_600_000;

export interface Open {
  key: string; // stable per ref: a changed question or a new GitHub Mobile number edits the same notice
  kind: "authored" | "task";
  ref: string;
  url: string;
  title: string;
  question: string;
  options: string[];
  head?: string;
}
export interface Posted {
  at: string; // first post
  hash: string; // body last sent
  issue?: number; // notice Issue in notify_repo, once found
  handled?: number; // id of the latest user comment already handled
  assigned?: boolean; // the target Issue/PR got the user as assignee
}
export type State = Record<string, Posted>;
/** Where each ref's latest decision was asked, so the resumed worker can report back on that Issue. */
export type Answered = Record<string, { repo: string; issue: number; choice: string; at: string }>;
const ANSWERED = join(ROOT, "logs", "decide-gh-answered.json");

export function openDecisions(): Open[] {
  const authored = pendingDecisions(readAuthored(), readDispatched(), readDecisions())
    .filter((d) => !d.held)
    .map((d) => ({ key: `authored:${d.url}`, kind: "authored" as const, ref: d.url, url: d.url, title: d.title, question: d.question, options: d.options, head: d.head }));
  const tasks = pendingTasks(readTasks())
    .filter((t) => !t.held)
    .map((t) => ({ key: `task:${t.id}`, kind: "task" as const, ref: t.id, url: t.url, title: t.title, question: t.question, options: t.options }));
  return [...authored, ...tasks];
}

/** A reply is an option by number or exact text (（推奨） optional); anything else is a free-text instruction. */
export function parseReply(reply: string, options: string[]): { choice: string; custom: boolean } {
  const r = reply.trim();
  const n = /^(\d+)[.)]?$/.exec(r);
  if (n && Number(n[1]) >= 1 && Number(n[1]) <= options.length) return { choice: options[Number(n[1]) - 1]!, custom: false };
  const exact = options.find((o) => o === r || o.replace(/（推奨）$/, "") === r);
  return exact ? { choice: exact, custom: false } : { choice: r, custom: true };
}

/** A GitHub Issue/PR the question is about: the notice links it and the user is assigned there too. */
export function githubTarget(url: string): { repo: string; number: number } | null {
  const m = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/(?:issues|pull)\/(\d+)/.exec(url);
  return m ? { repo: m[1]!, number: Number(m[2]) } : null;
}

export const isMobile = (o: Pick<Open, "question">) => /GitHub Mobile/.test(o.question);

const jst = (ms: number) => new Date(ms + 9 * 3_600_000).toISOString().slice(0, 16).replace("T", " ") + " JST";

/** Notice body: what to decide, the recommendation, the deadline and how to answer. */
export function render(o: Open, firstAt: number): { title: string; body: string } {
  const rec = o.options.find((x) => x.endsWith("（推奨）"));
  const due = isMobile(o) ? "番号は約 1 分で切れる。切れて新しい番号が出るたびに、この Issue を編集する" : `${jst(firstAt + DUE_MS)}（過ぎたら再確認して知らせる）`;
  const lines = [
    `**決めること**: ${o.question}`,
    "",
    `**対象**: ${o.url}`,
    "",
    ...(o.options.length ? ["**選択肢**", ...o.options.map((x, i) => `${i + 1}. ${x}`), ""] : []),
    `**推奨**: ${rec ? rec.replace(/（推奨）$/, "") : "なし"}`,
    "",
    `**期限**: ${due}`,
    "",
    isMobile(o) ? "GitHub Mobile で承認するだけでよい。承認は ledger が検出してこの Issue を閉じる。" : "**答え方**: この Issue に番号か自由記述でコメントする。",
  ];
  return { title: `[ledger] ${isMobile(o) ? "GitHub Mobile 承認" : "判断"}: ${o.title}`.slice(0, 240), body: lines.join("\n") };
}

const hash = (s: string) => new Bun.CryptoHasher("sha1").update(s).digest("hex").slice(0, 12);

/** Upsert new or changed notices, close notices whose question is gone (answered, withdrawn, decided elsewhere). */
export function plan(open: Open[], state: State, now = Date.now()): { upsert: (Open & { title2: string; body: string; hash: string })[]; close: string[] } {
  const keys = new Set(open.map((o) => o.key));
  const upsert = open.flatMap((o) => {
    const r = render(o, state[o.key] ? Date.parse(state[o.key]!.at) : now);
    const h = hash(r.title + r.body);
    return state[o.key]?.hash === h ? [] : [{ ...o, title2: r.title, body: r.body, hash: h }];
  });
  return { upsert, close: Object.keys(state).filter((k) => !keys.has(k)) };
}

export function readState(path = STATE): State {
  try {
    return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  } catch {
    return {};
  }
}
function writeJson(path: string, v: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(v, null, 1));
  renameSync(tmp, path);
}
const readAnswered = (): Answered => {
  try {
    return existsSync(ANSWERED) ? JSON.parse(readFileSync(ANSWERED, "utf8")) : {};
  } catch {
    return {};
  }
};

type Run = (cmd: string[]) => Exec;
function cfg() {
  const c = localConfig();
  const s = (v: unknown, d: string) => (typeof v === "string" && v ? v : d);
  const app = s(c.notify_app ?? c.authored_auto_merge_app ?? c.ghtkn_write_app, "");
  const repo = s(c.notify_repo, ""), user = s(c.notify_user, "");
  // No default: the notice repo and its assignee are this machine's choice (config/config.toml).
  if (!repo || !user) throw new Error("notify_repo and notify_user must be set in config/config.toml");
  return { repo, user, app };
}
function ghRun(app: string): Run {
  return (cmd) => run(cmd, { timeoutMs: 120_000, env: app ? { ...process.env, GHTKN_APP: app } : process.env });
}

/** Dispatch the bot workflow that creates/edits or closes the notice Issue. */
export function dispatch(gh: Run, repo: string, user: string, op: "upsert" | "close", key: string, title: string, body: string): void {
  const r = gh(["gh", "workflow", "run", WORKFLOW, "-R", repo, "-f", `op=${op}`, "-f", `key=${key}`, "-f", `title=${title}`, "-f", `body=${body}`, "-f", `assignee=${user}`]);
  if (r.code) throw new Error(`workflow ${op} ${key}: ${r.stderr.trim()}`);
}

/** Open notice Issues by marker key (list API: consistent right after the bot's write). */
function notices(gh: Run, repo: string): Map<string, number> {
  const r = gh(["gh", "api", "--paginate", `repos/${repo}/issues?labels=human-turn&state=open&per_page=100`, "--jq", '.[] | [.number, .body] | @json']);
  const m = new Map<string, number>();
  if (r.code) return m;
  for (const line of r.stdout.split("\n").filter(Boolean)) {
    const [n, body] = JSON.parse(line) as [number, string | null];
    const k = /<!-- ledger:(.+?) -->/.exec(body ?? "")?.[1];
    if (k) m.set(k, n);
  }
  return m;
}

/** The user's comments on the notice newer than `handled`, oldest first. */
function replies(gh: Run, repo: string, issue: number, user: string, handled = 0): { id: number; body: string }[] {
  const r = gh(["gh", "api", "--paginate", `repos/${repo}/issues/${issue}/comments?per_page=100`, "--jq", '.[] | {id, body, login: .user.login} | @json']);
  if (r.code) return [];
  return r.stdout.split("\n").filter(Boolean).map((l) => JSON.parse(l) as { id: number; body: string; login: string })
    .filter((c) => c.login === user && c.id > handled);
}

function record(o: Open, choice: string, custom: boolean): void {
  if (o.kind === "authored") decide(AUTHORED_LEDGER, o.ref, o.head ?? "", choice, custom);
  else decideTask(TASK_LEDGER, o.ref, choice, custom);
}

/** One pass: notify, read answers, close what is settled. `only` limits it to one ref (GitHub Mobile numbers can't wait for the next run). */
export function sync(only?: string, gh?: Run): number {
  const c = cfg();
  const g = gh ?? ghRun(c.app);
  const state = readState();
  let open = openDecisions();
  if (only) open = open.filter((o) => o.ref === only || o.key === only);
  const scoped: State = only ? Object.fromEntries(Object.entries(state).filter(([k]) => open.some((o) => o.key === k) || k.endsWith(`:${only}`))) : state;
  const p = plan(open, scoped);
  let failed = 0;
  const found = notices(g, c.repo);
  // Answers first: an answered question is closed on the next pass, not edited.
  const answered = new Set<string>();
  for (const o of open) {
    const s = state[o.key];
    const issue = s ? (s.issue ?? found.get(o.key)) : undefined;
    if (!s || !issue) continue;
    s.issue = issue;
    const rs = replies(g, c.repo, issue, c.user, s.handled);
    const last = rs.at(-1);
    if (!last || isMobile(o)) continue;
    try {
      const { choice, custom } = parseReply(last.body, o.options);
      record(o, choice, custom);
      s.handled = last.id;
      answered.add(o.key);
      const a = readAnswered();
      a[o.ref] = { repo: c.repo, issue, choice, at: new Date().toISOString() };
      writeJson(ANSWERED, a);
      console.log(`answered\t${o.key}\t${choice}`);
    } catch (e) {
      failed++;
      console.error(`error: answer ${o.key}: ${(e as Error).message}`);
    }
  }
  for (const u of p.upsert) {
    if (answered.has(u.key)) continue;
    try {
      dispatch(g, c.repo, c.user, "upsert", u.key, u.title2, u.body);
      state[u.key] = { ...(state[u.key] ?? { at: new Date().toISOString() }), hash: u.hash };
      console.log(`notified\t${u.key}`);
    } catch (e) {
      failed++;
      console.error(`error: ${(e as Error).message}`);
    }
    const t = githubTarget(u.url);
    if (t && !state[u.key]?.assigned) {
      const r = g(["gh", "api", "-X", "POST", `repos/${t.repo}/issues/${t.number}/assignees`, "-f", `assignees[]=${c.user}`]);
      if (!r.code && state[u.key]) state[u.key]!.assigned = true;
    }
  }
  for (const k of p.close) {
    try {
      const s = state[k]!;
      dispatch(g, c.repo, c.user, "close", k, "", s.handled ? "回答を記録した。ledger が続きを進める。" : "判断は不要になった（別の経路で決まった、または取り下げた）。");
      delete state[k];
      console.log(`closed\t${k}`);
    } catch (e) {
      failed++;
      console.error(`error: ${(e as Error).message}`);
    }
  }
  writeJson(STATE, state);
  return failed ? 1 : 0;
}

/** Close a notice opened by `notice`. */
export function dispatchClose(key: string, body: string, gh?: Run): boolean {
  try {
    const c = cfg();
    dispatch(gh ?? ghRun(c.app), c.repo, c.user, "close", key, "", body);
    return true;
  } catch (e) {
    console.error(`error: close ${key}: ${(e as Error).message}`);
    return false;
  }
}

/** A notice that is not a question (e.g. the worker login expired): one Issue, closed by the user. */
export function notice(key: string, title: string, body: string, gh?: Run): boolean {
  try {
    const c = cfg();
    dispatch(gh ?? ghRun(c.app), c.repo, c.user, "upsert", key, title, body);
    return true;
  } catch (e) {
    console.error(`error: notice ${key}: ${(e as Error).message}`);
    return false;
  }
}

if (import.meta.main) {
  const [cmd, arg] = process.argv.slice(2);
  if (cmd === "sync") process.exit(sync(arg));
  if (cmd === "list") {
    console.log(JSON.stringify(plan(openDecisions(), readState()), null, 1));
    process.exit(0);
  }
  if (cmd === "thread" && arg) {
    // arg is the ref (PR URL or task id); prints the notice Issue of its answered decision.
    const t = readAnswered()[arg];
    if (t) console.log(`${t.repo}\t${t.issue}\t${t.choice}`);
    process.exit(t ? 0 : 1);
  }
  console.error("usage: decide-gh.ts {sync [REF]|list|thread REF}");
  process.exit(2);
}
