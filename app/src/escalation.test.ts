import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gate, handOff, readLog, stats, type Event, type Gate } from "./escalation.ts";
import { escalated } from "./queue.ts";
import * as store from "./lib/store.ts";

const now = Date.parse("2026-12-03T00:00:00Z");
const search: Event = { event: "search", id: "s1", at: "2026-12-02T23:30:00Z", query: "GuardDuty", hits: [] };
const tmp = () => join(mkdtempSync(join(tmpdir(), "esc-")), "escalations");

test.each([undefined, "", "other", "constructor"])("kind %s distinguishes reversible work from a required retry", (kind) => {
  const p = tmp();
  expect(() => gate("t1", "q", { kind, planSearch: "s1" }, [search], now, p))
    .toThrow(/--kind.*該当する kind.*やり直す.*irreversible.*本人の承認.*どれにも当たらない可逆な判断.*人に上げず.*推奨案.*note に理由を 1 行/);
  expect(readLog(p)).toMatchObject([{ event: "refused", why: expect.stringContaining("--kind") }]);
});

const incomplete: [string, Gate, string][] = [
  ...[undefined, " ", "NaN", "Infinity", "-1"].map((monthlyUsd): [string, Gate, string] =>
    ["invalid estimate " + monthlyUsd, { kind: "cost", monthlyUsd, planSearch: "s1" }, "--monthly-usd"]),
  ["missing search", { kind: "irreversible" }, "--plan-search"],
  ["unknown search", { kind: "irreversible", planSearch: "other" }, "--plan-search"],
  ["low cost without search", { kind: "cost", monthlyUsd: "30" }, "--plan-search"],
];

function expectRetry(g: Gate, why: string, at = search.at) {
  const p = tmp();
  let message = "";
  try {
    gate("t1", "q", g, [{ ...search, at }], now, p);
  } catch (err) {
    message = (err as Error).message;
  }
  expect(message).toContain(why);
  expect(message).toContain("確認をやり直す");
  expect(message).toContain("実行しない");
  expect(message).not.toMatch(/推奨案|人に上げず/);
  expect(readLog(p)).toMatchObject([{ event: "refused", why: expect.stringContaining(why) }]);
}

test.each(incomplete)("%s requires a retry", (_, g, why) => expectRetry(g, why));

test.each(["0", "30", "100"])("verified monthly cost %s can proceed on cost alone", (monthlyUsd) => {
  const p = tmp();
  expect(() => gate("t1", "q", { kind: "cost", monthlyUsd, planSearch: "s1" }, [search], now, p)).toThrow(/閾値.*費用だけ.*推奨案で進めて.*不可逆な操作には本人の承認/);
  expect(readLog(p).map((e) => e.event)).toEqual(["refused"]);
});

test("a usage limit is retried, never asked; a question about a rate limit setting still passes", () => {
  const p = tmp();
  expect(() => gate("t1", "GitHub secondary rate limit で取得できない", { kind: "auth", planSearch: "s1" }, [search], now, p)).toThrow(/ここで終了する。queue が後で再実行する。$/);
  expect(readLog(p).map((e) => e.event)).toEqual(["refused"]);
  expect(gate("t2", "rate limit を緩める?", { kind: "policy", planSearch: "s1" }, [search], now, p)).toBe("[方針] rate limit を緩める?");
});

test("a stale or invalid search cannot authorize an irreversible operation", () => {
  const g = { kind: "irreversible", planSearch: "s1" };
  expectRetry(g, "古い", "2026-12-02T21:00:00Z");
  expectRetry(g, "日時が不正", "invalid");
  expectRetry(g, "日時が不正", "2026-12-03T01:00:00Z");
});

test("in scope passes with its kind in the question", () => {
  const p = tmp();
  expect(gate("t1", "Shield Advanced?", { kind: "cost", monthlyUsd: "3000", planSearch: "s1" }, [search], now, p)).toBe("[費用 月 3000 ドル] Shield Advanced?");
  expect(gate("t2", "S3 を消す?", { kind: "irreversible", planSearch: "s1" }, [search], now, p)).toBe("[不可逆] S3 を消す?");
  const s = stats([...readLog(p), { event: "resolved", id: "s1", at: "2026-12-03T00:00:00Z", ref: "t3", by: "https://github.com/example-org/plans/issues/203" }]);
  expect(s["2026-11-30"]).toEqual({ dispatched: 2, resolved_by_plan: 1, refused: 0, plan_ratio: 1 / 3 });
});

test("a worker off the escalate runner hands the question over instead of reaching the human", () => {
  const path = join(mkdtempSync(join(tmpdir(), "handoff-")), "ai_escalations");
  const cfg = { worker_commands: { escalate: ["claude"] } };
  const env = { LEDGER_JOB: "1", QUEUE_URL: "u" };
  expect(() => handOff("t1", "why", env, cfg, path)).toThrow("強いモデルに引き継いだ");
  expect(store.rows<any>(path).map((r) => [r.url, r.ref])).toEqual([["u", "t1"]]);
  expect(() => handOff("t1", "why", { ...env, QUEUE_ESCALATED: "1" }, cfg, path)).not.toThrow();
  expect(() => handOff("t1", "why", env, {}, path)).not.toThrow();
  expect(() => handOff("t1", "why", {}, cfg, path)).not.toThrow();
});

test("the escalate runner takes handed-off jobs and every last attempt", () => {
  const cfg = { worker_commands: { escalate: ["claude"] } };
  const job: any = { url: "u", attempts: 1, state: "running", head: "h", updated: "x" };
  expect(escalated(job, cfg)).toBe(false);
  expect(escalated({ ...job, escalate: true }, cfg)).toBe(true);
  expect(escalated({ ...job, attempts: 3 }, cfg)).toBe(true);
  expect(escalated({ ...job, attempts: 3 }, {})).toBe(false);
});
