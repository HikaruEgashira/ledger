#!/usr/bin/env bun
// Answer pending authored-PR questions that match past human answers or carry a recommendation, once human decisions settle for QUIET_MS.
import * as store from "./lib/store.ts";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  AUTHORED_LEDGER,
  CLOSE,
  HOLD,
  RETRY,
  decide,
  pendingDecisions,
  readAuthored,
  readDecisions,
  readDispatched,
  readHistory,
  type PendingDecision,
} from "./authored-prs.ts";
import { KINDS } from "./escalation.ts";
import { localConfig } from "./lib/org.ts";
import { decideTask, historyPath as taskHistoryPath, pendingTasks, readTasks, TASK_LEDGER } from "./tasks.ts";
import { exec } from "./lib/util.ts";
import { BATCH, oneShot, workerCommand } from "./lib/worker.ts";

export const QUIET_MS = 10 * 60_000;
const ROOT = resolve(import.meta.dir, "../..");
// Distilled policy from human answers; workers read it before dispatching.
export const memoryPath = (ledger: string) => join(dirname(ledger), "logs", "decision-memory.md");
export function readMemory(ledger = AUTHORED_LEDGER): string {
  try {
    return readFileSync(memoryPath(ledger), "utf8");
  } catch {
    return "";
  }
}
export function writeMemory(ledger: string, rules: string[]): void {
  const body = ["# Decision memory", "", "Generalized from the human's answers on the decide tab (auto-generated; edit freely).", "", ...rules.map((r) => `- ${r}`), ""].join("\n");
  mkdirSync(dirname(memoryPath(ledger)), { recursive: true });
  const tmp = `${memoryPath(ledger)}.tmp-${process.pid}`;
  writeFileSync(tmp, body);
  renameSync(tmp, memoryPath(ledger));
}
const statePath = (ledger: string) => join(dirname(ledger), "auto_decide_state");

export interface Example {
  question: string;
  choice: string;
  options: string[];
  /** "pr" for own PRs, "task:<source>" for work-tool tasks; a precedent only transfers within the same kind. */
  kind?: string;
}
/** Human answers only (auto answers would reinforce themselves); the legacy decision state seeds the log. */
export function examples(ledger = AUTHORED_LEDGER): { examples: Example[]; last: string | null } {
  const seen = new Set<string>();
  const out: (Example & { at: string })[] = [];
  const legacy = Object.entries(readDecisions(ledger)).map(([url, d]) => ({ ...d, url, options: [] as string[] }));
  // Work-tool task answers teach the same memory as own-PR answers.
  const tasks = store.rows(taskHistoryPath(ledger === AUTHORED_LEDGER ? TASK_LEDGER : ledger))
    .map((h: any) => ({ ...h, url: h.id, kind: `task:${String(h.id).split(":")[0]}` }));
  for (const h of [...readHistory(ledger), ...legacy, ...tasks]) {
    if (h.by === "auto" || h.choice === HOLD || seen.has(h.url + h.at)) continue;
    seen.add(h.url + h.at);
    out.push({ question: h.question, choice: h.choice, options: h.options ?? [], kind: (h as { kind?: string }).kind ?? "pr", at: h.at });
  }
  out.sort((a, b) => a.at.localeCompare(b.at));
  return { examples: out.map(({ at: _, ...e }) => e), last: out.at(-1)?.at ?? null };
}

export type Watch = { state: "idle" } | { state: "watching"; due_at: number } | { state: "due"; last: string };
/** Watching starts at a new human answer and fires QUIET_MS after the latest one. */
export function watch(last: string | null, handled: string | null, now: number): Watch {
  if (!last || last === handled) return { state: "idle" };
  const due_at = Date.parse(last) + QUIET_MS;
  return now >= due_at ? { state: "due", last } : { state: "watching", due_at };
}
export function readHandled(ledger = AUTHORED_LEDGER): string | null {
  try {
    return store.doc<{ handled?: string }>(statePath(ledger), {}).handled ?? null;
  } catch {
    return null;
  }
}
export function writeHandled(ledger: string, handled: string): void {
  store.setDoc(statePath(ledger), { handled });
}

export function prompt(ex: Example[], pending: PendingDecision[], memory = ""): string {
  return [
    "You auto-answer questions an agent asked about the user's own pull requests and work-tool tasks, using only the user's past answers as precedent.",
    "Answer a pending question ONLY when a past question is clearly the same kind of situation and the past choice transfers unambiguously.",
    "The answer must be copied verbatim from that pending question's options, and must be the very same text the past answer chose. A precedent only counts when it offered exactly the same options for the same kind of item; a merely similar topic is not precedent. When unsure, omit the question.",
    "Reversible work is decided without the human: creating a PR, pushing, merging, deploying, applying, closing, or running something is answered with the recommended option.",
    "Leave to the human only an option that deletes data or resources, rewrites history, revokes or grants access, approves or authenticates as the user, spends a large amount, publishes or transfers something, runs outside the sandbox, changes what belongs to someone else, or speaks to others in the user's name (reply, comment, send, request).",
    "Judge what the option carries out together with its question (「はい」 to a deletion is a deletion). When you cannot tell whether it is one of those, omit the question.",
    `Never answer "${HOLD}".`,
    `A pending question that names a recommended option (推奨) is answered with that option, precedent "${RECOMMENDED}", unless it is left to the human by the rule above.`,
    "Also write the decision memory: short rules (Japanese, one line each), each restating what past answers actually chose. Give each rule the indexes of the past answers that chose it.",
    "Do not add a restriction no past answer states. In particular, never write that a kind of decision is reserved for the human, or forbidden, because it looks risky or because the question reached them. Drop such rules from the current memory.",
    "Reply with only a JSON object: {\"answers\": [{\"url\": string, \"choice\": string, \"precedent\": number | \"recommended\"}], \"memory\": [{\"rule\": string, \"precedents\": number[]}]} where precedent is the index of the past answer.",
    "",
    "CURRENT MEMORY:",
    memory || "(empty)",
    "",
    "PAST ANSWERS:",
    JSON.stringify(ex.map((e, i) => ({ i, kind: e.kind, question: e.question, options: e.options, choice: e.choice }))),
    "",
    "PENDING QUESTIONS:",
    JSON.stringify(pending.map((p) => ({ url: p.url, repository: p.repository, title: p.title, question: p.question, options: p.options }))),
  ].join("\n");
}

export const RECOMMENDED = "recommended";
export interface AutoAnswer {
  url: string;
  choice: string;
  precedent: number | typeof RECOMMENDED;
}
// Left to the human: what cannot be taken back, needs the user in person, or touches others. Reversible work is not listed.
const HUMAN_ONLY = new RegExp(
  [
    "削除|消去|破棄|消す|delete|drop\\b|destroy|purge|truncate|rm -",
    "force[- ]?push|強制\\s*(push|プッシュ)|履歴を書き換え(?!ず|ない)|reset --hard",
    "失効|revoke|(鍵|キー|トークン|証明書|アカウント)[^、。]{0,8}無効|権限|付与|grant\\b|招待|アクセスを?許可",
    "承認|approve|認証|auth\\b|login|ログイン|サインイン",
    "費用|購入|課金|契約|支払|有料|[0-9]\\s*(円|ドル|USD)|\\$\\s*[0-9]",
    "(?<!非)公開|publish|\\bpublic\\b|移管|譲渡|transfer",
    "サンドボックス外|sandbox",
    "(他人|他者|他の人|相手|さん|所有者|オーナー)\\s*の\\s*(PR|ブランチ|branch|リポジトリ|repo|Issue|チケット|設定|リソース|環境|アカウント|コード|データ|ファイル|ページ|予定)",
    "返信|返答|と返す|投稿|送信|送る|連絡|問い合わせ|コメント|リアクション|スタンプ|メンション|伝え|依頼|申請",
  ].join("|"),
  "i",
);
/** An option that only says "go ahead" carries out what its question describes. */
const BARE = /^((はい|yes|ok)([、,\s].*)?|(この|その|推奨)?(まま|案で|通り)?(許可|承諾|進め|実行|実施|対応|適用|反映|apply|deploy|デプロイ|merge|マージ|push)(る|する|してよい|てよい)?)$/i;
/** The worker asked under a kind that is the human's by definition (escalation.ts gate prefixes the question with it). */
const HUMAN_KIND = new RegExp(`^\\[(${[KINDS.cost, KINDS.irreversible, KINDS.auth, KINDS.others].join("|")})[ \\]]`);
/** Not doing it is safe whatever the kind. */
const DECLINE = /(しない|しません|不要|残す|維持(する)?|見送る?|やめる|待つ|据え置く|せず\s*(done|完了|終了)(に?する)?)$/;
/** A negated action ("返信せず done", "投稿しない") is the safe side; only the affirmative wording counts. */
export function humanOnly(choice: string, question = ""): boolean {
  if (choice === CLOSE || choice === RETRY) return false;
  const plain = choice.replace(/[（(][^（()）]*[)）]\s*$/, "").trim();
  const affirmed = (s: string) => s.replace(/[^\s、。（()）]*?(せず|しない|しません)/g, "");
  if (HUMAN_ONLY.test(affirmed(choice)) || (BARE.test(plain) && HUMAN_ONLY.test(affirmed(question)))) return true;
  return HUMAN_KIND.test(question) && !DECLINE.test(plain);
}
/** The worker marked a recommendation: in the option itself, or by quoting the option's text in the question. */
const recommends = (p: PendingDecision, choice: string) => choice.includes("推奨") || (p.question.includes("推奨") && p.question.includes(choice.slice(0, 20)));
export interface MemoryRule {
  rule: string;
  precedents: number[];
}
/** Workers obey the memory as the human's word, so a rule survives only with the human answers it came from. */
export function groundedRules(memory: MemoryRule[], ex: Example[]): string[] {
  return memory
    .filter((m) => m.precedents.length > 0 && m.precedents.every((i) => Number.isInteger(i) && ex[i]))
    .map((m) => `${m.rule}（根拠: ${[...new Set(m.precedents)].map((i) => `「${ex[i]!.choice}」`).join("、")}）`);
}
export function parseReply(text: string): { answers: unknown; memory: MemoryRule[] | null } {
  const m = /\{[\s\S]*\}/.exec(text);
  try {
    const o = JSON.parse(m![0]);
    const valid = (r: any) => typeof r?.rule === "string" && r.rule.trim() && Array.isArray(r.precedents);
    const memory = Array.isArray(o.memory) && o.memory.every(valid) ? o.memory.map((r: MemoryRule) => ({ rule: r.rule.trim().replace(/\s+/g, " "), precedents: r.precedents })) : null;
    return { answers: o.answers, memory };
  } catch {
    return { answers: [], memory: null };
  }
}
/** Keep only answers to still-pending questions with a listed option and a real precedent. */
const FIXED = new Set([RETRY, HOLD, CLOSE]);
const own = (options: string[]) => [...new Set(options.filter((o) => !FIXED.has(o)))].sort();
export const kindOf = (p: PendingDecision) => (p.url.startsWith(TASK_REF) ? `task:${p.url.slice(TASK_REF.length).split(":")[0]}` : "pr");
/**
 * The same situation, checked structurally rather than by wording: the same kind of item, offering exactly the
 * same worker-written options, answered with the same option. A different question template is a different situation.
 */
export function sameSituation(p: PendingDecision, ex: Example | undefined, choice: string): boolean {
  if (!ex || ex.choice !== choice || ex.kind !== kindOf(p)) return false;
  const [a, b] = [own(p.options), own(ex.options)];
  return a.length > 0 && a.length === b.length && a.every((o, i) => o === b[i]);
}
export function parseAnswers(raw: unknown, pending: PendingDecision[], ex: Example[]): AutoAnswer[] {
  if (!Array.isArray(raw)) return [];
  const byUrl = new Map(pending.map((p) => [p.url, p]));
  const done = new Set<string>();
  return raw.filter((a): a is AutoAnswer => {
    const p = byUrl.get(a?.url);
    // A precedent transfers only as the very same answer; a loose analogy picking a different option is not precedent.
    const ok =
      !!p &&
      !done.has(p.url) &&
      a.choice !== HOLD &&
      p.options.includes(a.choice) &&
      !humanOnly(a.choice, p.question) &&
      (a.precedent === RECOMMENDED ? recommends(p, a.choice) : Number.isInteger(a.precedent) && sameSituation(p, ex[a.precedent], a.choice));
    if (ok) done.add(p!.url);
    return ok;
  });
}

function ask(text: string): string {
  const r = exec(oneShot(workerCommand(), text, { ...BATCH, json: true }), { timeoutMs: 10 * 60_000, cwd: ROOT });
  if (r.code !== 0) throw new Error(`auto-decide model call failed: ${r.stderr.slice(0, 300)}`);
  try {
    return String(JSON.parse(r.stdout).result ?? "");
  } catch {
    return r.stdout;
  }
}

function closePr(url: string): void {
  const app: unknown = localConfig().authored_auto_merge_app;
  if (typeof app !== "string" || !app) throw new Error("authored_auto_merge_app is not set");
  const r = exec(["gh", "pr", "close", url], { env: { ...process.env, GHTKN_APP: app } });
  if (r.code !== 0) throw new Error(`gh pr close failed: ${r.stderr.trim()}`);
}

// Work-tool task questions ride along under a prefixed url so one model call answers both kinds.
export const TASK_REF = "task:";
const taskLedgerFor = (ledger: string) => (ledger === AUTHORED_LEDGER ? TASK_LEDGER : join(dirname(ledger), "tasks"));
function pendingAll(ledger: string): PendingDecision[] {
  const prs = pendingDecisions(readAuthored(ledger), readDispatched(ledger), readDecisions(ledger));
  let tasks: PendingDecision[] = [];
  try {
    tasks = pendingTasks(readTasks(taskLedgerFor(ledger))).map((t) => ({ url: TASK_REF + t.id, repository: t.source, pr_number: 0, title: t.title, reason: t.axis as any, head: "", question: t.question, options: t.options, asked_at: "", held: t.held }));
  } catch {}
  return [...prs, ...tasks].filter((p) => !p.held);
}
/** Pending questions the worker marked with a recommendation; a new one is a reason to run without waiting for a human answer. */
export function recommendedKey(ledger = AUTHORED_LEDGER): string {
  return pendingAll(ledger)
    .filter((p) => p.options.some((o) => recommends(p, o)))
    .map((p) => p.url + "@" + p.question.length)
    .sort()
    .join("\n");
}

export function run(ledger = AUTHORED_LEDGER, model = ask, close = closePr): AutoAnswer[] {
  const { examples: ex } = examples(ledger);
  const pending = pendingAll(ledger);
  if (!ex.length && !pending.some((p) => p.options.some((o) => recommends(p, o)))) return [];
  const reply = parseReply(model(prompt(ex, pending, readMemory(ledger))));
  if (reply.memory) writeMemory(ledger, groundedRules(reply.memory, ex));
  const answers = parseAnswers(reply.answers, pending, ex);
  const applied: AutoAnswer[] = [];
  for (const a of answers) {
    const p = pending.find((x) => x.url === a.url)!;
    try {
      if (a.url.startsWith(TASK_REF)) decideTask(taskLedgerFor(ledger), a.url.slice(TASK_REF.length), a.choice, false, "auto");
      else {
        if (a.choice === CLOSE) close(a.url);
        decide(ledger, a.url, p.head, a.choice, false, "auto");
      }
      applied.push(a);
      console.log(JSON.stringify({ event: "AUTO_DECIDED", url: a.url, choice: a.choice, precedent: a.precedent === RECOMMENDED ? RECOMMENDED : ex[a.precedent]!.question, at: new Date().toISOString() }));
    } catch (e) {
      console.error(`error: auto-decide ${a.url}: ${(e as Error).message}`);
    }
  }
  return applied;
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { ledger: { type: "string", default: AUTHORED_LEDGER } } });
  run(values.ledger!);
}
