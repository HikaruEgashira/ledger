import { expect, test } from "bun:test";
import * as store from "./lib/store.ts";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLOSE, HOLD, readDecisions, readDispatched, readHistory } from "./authored-prs.ts";
import { QUIET_MS, RECOMMENDED, examples, parseAnswers, parseReply, readMemory, run, watch } from "./auto-decide.ts";

test("watch fires QUIET_MS after the latest unhandled human answer", () => {
  const t = "2026-01-01T00:00:00.000Z";
  expect(watch(null, null, 0).state).toBe("idle");
  expect(watch(t, t, Date.parse(t) + QUIET_MS).state).toBe("idle");
  expect(watch(t, null, Date.parse(t) + QUIET_MS - 1)).toEqual({ state: "watching", due_at: Date.parse(t) + QUIET_MS });
  expect(watch(t, "older", Date.parse(t) + QUIET_MS)).toEqual({ state: "due", last: t });
});

const pend = (url: string, options: string[]) => ({ url, repository: "o/r", pr_number: 1, title: "t", reason: "conflict" as any, head: "h", question: "q", options, asked_at: "a", held: false });
test("parseAnswers keeps only listed, non-hold options with a precedent, once per PR", () => {
  const p = [pend("u", ["A", HOLD]), pend("v", ["B"])];
  const ex = [{ question: "q", choice: "A", options: ["A", HOLD], kind: "pr" }];
  const out = parseAnswers(JSON.parse('[{"url":"u","choice":"A","precedent":0},{"url":"u","choice":"A","precedent":0},{"url":"v","choice":"Z","precedent":0},{"url":"v","choice":"B","precedent":5},{"url":"w","choice":"A","precedent":0}]'), p, ex);
  expect(out).toEqual([{ url: "u", choice: "A", precedent: 0 }]);
  expect(parseAnswers([{ url: "u", choice: HOLD, precedent: 0 }], p, ex)).toEqual([]);
  expect(parseAnswers("nope", p, ex)).toEqual([]);
  expect(parseReply("nope")).toEqual({ answers: [], memory: null });
  expect(parseReply('x {"answers":[],"memory":["a"]}').memory).toBeNull();
});

test("run answers by precedent, logs it as auto, and learns only from human answers", () => {
  const dir = mkdtempSync(join(tmpdir(), "auto-"));
  const ledger = join(dir, "authored_prs");
  mkdirSync(join(dir, "logs"));
  const row = (url: string) => JSON.stringify({ url, repository: "o/r", pr_number: 1, title: "t", status: "mine_changes_requested", reason: "conflict", head_sha: "h", pending_reviewers: [], responded_reviewers: [] });
  store.setRows(ledger, [row("u"), row("v")].map((l) => JSON.parse(l)));
  store.append(join(dir, "authored_decisions"), { url: "old", head: "x", question: "empty diff, close?", choice: CLOSE, options: ["手元で対応する", "Retry", CLOSE, HOLD], at: "2026-01-01T00:00:00Z", by: "human" });
  const at = "2026-01-02T00:00:00Z";
  store.setMap(join(dir, "authored_dispatched"), { u: { head: "h", reason: "empty diff again", at, options: ["手元で対応する"] }, v: { head: "h", reason: "unrelated", at } });
  const closed: string[] = [];
  const out = run(ledger, () => JSON.stringify({ answers: [{ url: "u", choice: CLOSE, precedent: 0 }], memory: [{ rule: "差分が空のPRはcloseする", precedents: [0] }, { rule: "merge は人に委ねる", precedents: [] }, { rule: "削除は人に委ねる", precedents: [9] }] }), (u) => closed.push(u));
  expect(readMemory(ledger)).toContain("- 差分が空のPRはcloseする");
  expect(readMemory(ledger)).not.toContain("人に委ねる");
  expect(out.map((a) => a.url)).toEqual(["u"]);
  expect(closed).toEqual(["u"]);
  expect(readDispatched(ledger).u).toBeUndefined();
  expect(readDispatched(ledger).v).toBeDefined();
  expect(readDecisions(ledger).u.by).toBe("auto");
  expect(readHistory(ledger).at(-1)).toMatchObject({ url: "u", by: "auto" });
  expect(examples(ledger).examples).toHaveLength(1);
});

test("parseAnswers takes a recommendation only when the worker marked it", () => {
  const p = [pend("u", ["A を推奨", "B"]), { ...pend("v", ["Cをする", "D"]), question: "Cをする を推奨。どうしますか？" }, pend("w", ["E", "F"])];
  const raw = ["u", "v", "w"].map((url, i) => ({ url, choice: [p[0]!.options[0], "Cをする", "E"][i], precedent: RECOMMENDED }));
  expect(parseAnswers(raw, p, []).map((a) => a.url)).toEqual(["u", "v"]);
});

import { readTasks } from "./tasks.ts";
import { recommendedKey, TASK_REF } from "./auto-decide.ts";
test("run answers a recommended task question with no precedent at all", () => {
  const dir = mkdtempSync(join(tmpdir(), "auto-t-"));
  const ledger = join(dir, "authored_prs");
  mkdirSync(join(dir, "logs"));
  store.setRows(ledger, []);
  const task = { id: "slack:1", source: "slack", axis: "respond", url: "https://x", title: "t", counterpart: "c", ball: "human", activity: "a", question: "どう直す？", options: ["Aに直す（推奨）", "B"], intake_at: "t", synced_at: "t" };
  store.setRows(join(dir, "tasks"), [task]);
  expect(recommendedKey(ledger)).toContain(TASK_REF + "slack:1");
  const out = run(ledger, () => JSON.stringify({ answers: [{ url: TASK_REF + "slack:1", choice: "Aに直す（推奨）", precedent: RECOMMENDED }], memory: [] }));
  expect(out).toHaveLength(1);
  expect(readTasks(join(dir, "tasks"))[0]!.answer).toMatchObject({ choice: "Aに直す（推奨）", by: "auto" });
  expect(recommendedKey(ledger)).toBe("");
});

import { humanOnly } from "./auto-decide.ts";
test("humanOnly leaves deletion, access, identity, cost, publication, sandbox, others' property and outward speech to the human", () => {
  for (const c of [
    "使っていない S3 バケットを削除する（推奨）",
    "force-push で履歴を書き換える",
    "古い API キーを失効させる",
    "bot に write 権限を付与する",
    "再認証して台帳に取り込む",
    "PR を承認する",
    "上位プランを契約する",
    "リポジトリを公開する",
    "org へ移管する",
    "gcloud をサンドボックス外で実行してキーを調査し、結果をチケットにコメントする",
    "SKILL.md に PR 作成禁止を追記するPRを作る（サンドボックス外で実行）",
    "田中さんのブランチを直す",
    "心当たりなしとスレッドに返信して done",
    "Aと返す",
    "公開DNS（A レコード）の削除を依頼する",
  ])
    expect([c, humanOnly(c)]).toEqual([c, true]);
});
test("humanOnly decides reversible work without the human", () => {
  for (const c of [
    "PR を作って main に merge する（推奨）",
    "修正を push する",
    "staging に deploy する",
    "terraform apply を実行する",
    "対応不要として閉じる",
    "再実行する",
    "非公開のまま進める",
    "不要",
    "返信せず done（tosa / ken-san の対応に任せる）",
    CLOSE,
    "#156 内でテストを直す",
  ])
    expect([c, humanOnly(c)]).toEqual([c, false]);
});
test("humanOnly reads a bare go-ahead and the escalation kind with the question", () => {
  expect(humanOnly("実行する（推奨）", "本番の古いテーブルの削除を実行してよいか")).toBe(true);
  expect(humanOnly("はい、進める", "本番の古いテーブルの削除を実行してよいか")).toBe(true);
  expect(humanOnly("はい", "PR を merge してよいか")).toBe(false);
  // The kind alone keeps an acting option with the human; declining is always safe.
  expect(humanOnly("有効化する（推奨）", "[費用 月 300 ドル] 監視を有効化するか")).toBe(true);
  expect(humanOnly("認証した", "[本人の認証] GitHub Mobile の番号")).toBe(true);
  expect(humanOnly("残す（推奨）", "[不可逆] 古いデータを消すか")).toBe(false);
  expect(humanOnly("A 案で実装する（推奨）", "[方針] どちらにするか")).toBe(false);
});
test("parseAnswers takes a recommended reversible action and refuses a recommended irreversible one", () => {
  const p = [pend("u", ["PR を作って merge する（推奨）", "見送る"]), pend("v", ["データを削除する（推奨）", "残す"])];
  const raw = p.map((x) => ({ url: x.url, choice: x.options[0]!, precedent: RECOMMENDED }));
  expect(parseAnswers(raw, p, []).map((a) => a.url)).toEqual(["u"]);
});

test("a precedent transfers only as the same answer, and never to a risky option", () => {
  const p = [pend("u", ["gcloud をサンドボックス外で実行して調査する", "人が調査する"]), pend("v", ["不要", "伝えた"]), pend("w", ["不要", "伝えた"])];
  const ex = [{ question: "サンドボックス外で実行してよいか", choice: "サンドボックス外で実行してよい", options: [] }, { question: "kaworu 宛: リマインド", choice: "不要", options: ["不要", "伝えた"], kind: "pr" }, { question: "視聴依頼", choice: "見た", options: [] }];
  const raw = [
    { url: "u", choice: "gcloud をサンドボックス外で実行して調査する", precedent: 0 },
    { url: "v", choice: "不要", precedent: 1 },
    { url: "w", choice: "不要", precedent: 2 },
  ];
  expect(parseAnswers(raw, p, ex).map((a) => a.url)).toEqual(["v"]);
  expect(parseAnswers([{ url: "u", choice: "gcloud をサンドボックス外で実行して調査する（推奨）", precedent: RECOMMENDED }], [pend("u", ["gcloud をサンドボックス外で実行して調査する（推奨）"])], [])).toEqual([]);
});

import { sameSituation } from "./auto-decide.ts";
test("a precedent transfers only from the same situation: same kind, same options, same choice", () => {
  const task = (id: string, options: string[]) => ({ ...pend(TASK_REF + id, options), question: "q" });
  const kaworu = { question: "kaworu 宛: 仮計上リマインド", choice: "不要", options: ["伝えた", "不要", "Retry", "Hold"], kind: "task:slack" };
  // Same template (watched-person FYI) in the same source: transfers.
  expect(sameSituation(task("slack:C1:1", ["伝えた", "不要", "Retry", "Hold"]), kaworu, "不要")).toBe(true);
  // Same harmless answer, but a different question template (expense reminder vs peer reviewer pick): not precedent.
  expect(sameSituation(task("slack:D1:2", ["対応した", "不要", "Retry", "Hold"]), { question: "ピアレビュアー選出", choice: "不要", options: ["選んだ", "不要"], kind: "task:slack" }, "不要")).toBe(false);
  // Same options, different source or an own PR: not precedent.
  expect(sameSituation(task("jira:X-1", ["伝えた", "不要"]), kaworu, "不要")).toBe(false);
  expect(sameSituation(pend("https://github.com/o/r/pull/1", ["伝えた", "不要"]), kaworu, "不要")).toBe(false);
  // Legacy answers without options, and questions with only the fixed options, never transfer.
  expect(sameSituation(pend("u", [CLOSE]), { question: "q", choice: CLOSE, options: [], kind: "pr" }, CLOSE)).toBe(false);
  expect(sameSituation(pend("u", ["Retry", CLOSE, HOLD]), { question: "q", choice: CLOSE, options: ["Retry", CLOSE, HOLD], kind: "pr" }, CLOSE)).toBe(false);
  // Different answer than the precedent chose: not precedent.
  expect(sameSituation(task("slack:C1:1", ["伝えた", "不要"]), kaworu, "伝えた")).toBe(false);
});
