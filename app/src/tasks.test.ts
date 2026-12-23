import { describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cardRef, loadSources, parseSource, sourceKey } from "./lib/sources.ts";
import { decideTask, closeStale, groupVersion, askedOfMe, releaseUnasked, unansweredAsk, selfNamesIn, QUIET_MS, RECHECK_MS, dispatchQuestion, restartRecheck, quietRechecks, advance, counterpartActivity, ownEditCapped, groups, idFromUrl, sourcePeople, keywordPlan, taskCard, taskCards, LOOKBACK_MS, merge, readWatermark, pendingTasks, settled, syncPrompt, watchedThreads, excludedScope, scopeFilter, ignoreReason, taskTargets, validate, settleMembers, closeBlocker, applyReply, slackInvolved, backoffFollowUp, prStates, FOLLOW_UP_MS, blockedSource, releaseBlocked, readTasks, writeTasks, type Incoming, type Person, type TaskRow } from "./tasks.ts";

const I = (o: Partial<Incoming> = {}): Incoming => ({
  id: "jira:PROJ-1",
  source: "jira",
  axis: "review",
  url: "https://example.atlassian.net/browse/PROJ-1",
  title: "t",
  counterpart: "a",
  activity: "1",
  ball: "mine",
  ...o,
});
const now = "2026-11-24T00:00:00Z";

describe("tasks", () => {
  it("validates ids and urls", () => {
    expect(() => validate(I())).not.toThrow();
    expect(() => validate(I({ source: "slack" }))).toThrow(); // source mismatch with url
    expect(() => validate(I({ url: "https://evil.example/x" }))).toThrow();
    expect(validate(I({ thread: [{ author: "a", at: now, text: "x" }] })).thread).toEqual([{ author: "a", at: now, text: "x" }]);
    expect(() => validate(I({ thread: [{ author: "a" }] as never }))).toThrow(); // a partial thread is never stored
  });
  it("derives ids from urls so a masked id is ignored", () => {
    const url = "https://x.slack.com/archives/C01ABC/p1794971997292459";
    expect(validate(I({ source: "slack", id: "slack:C01ABC:1794971997.292459", url })).id).toBe("slack:C01ABC:1794971997.292459");
    expect(idFromUrl(url + "?thread_ts=1794971000.000100&cid=C01ABC")).toBe("slack:C01ABC:1794971000.000100");
    expect(idFromUrl("https://x.atlassian.net/browse/OPS2-8420")).toBe("jira:OPS2-8420");
  });
  it("keeps worker state until activity changes", () => {
    let { rows } = merge([], [I()], now);
    rows = rows.map((r) => ({ ...r, ball: "theirs", follow_up_at: "2026-11-26T00:00:00Z" }) as TaskRow);
    expect(merge(rows, [I()], now).rows[0]!.ball).toBe("theirs");
    const moved = merge(rows, [I({ activity: "2" })], now);
    expect(moved.rows[0]!.ball).toBe("mine");
    expect(moved.rows[0]!.follow_up_at).toBeUndefined();
    expect(moved.changed).toEqual(["jira:PROJ-1"]);
  });
  it("marks keyword hits and re-reads via on new activity", () => {
    expect(() => validate(I({ via: "other" as any }))).toThrow();
    let { rows } = merge([], [I({ via: "keyword" })], now);
    expect(rows[0]!.via).toBe("keyword");
    expect(merge(rows, [I({ via: "keyword", activity: "2" })], now).rows[0]!.via).toBe("keyword");
    expect(merge(rows, [I()], now).rows[0]!.via).toBeUndefined(); // a non-keyword search saw it
    const mine = merge([], [I()], now).rows;
    expect(merge(mine, [I({ via: "keyword", activity: "2" })], now).rows[0]!.via).toBeUndefined(); // keyword never marks my thread
  });
  it("targets mine, due timers and answered questions", () => {
    const base = merge([], [I({ activity: "2026-11-24T00:00:00Z" })], now).rows[0]!;
    const t = Date.parse("2026-11-25T00:00:00Z");
    expect(taskTargets([base], t).length).toBe(1);
    expect(taskTargets([{ ...base, for: "alice" }], t)[0]!.scope).toBe("watched");
    expect(taskTargets([{ ...base, ball: "theirs", follow_up_at: "2026-11-26T00:00:00Z" }], t)).toEqual([]);
    expect(taskTargets([{ ...base, ball: "theirs", follow_up_at: "2026-11-24T12:00:00Z" }], t).length).toBe(1);
    const asked: TaskRow = { ...base, ball: "human", question: "q", rechecked_at: "2026-11-24T12:00:00Z" };
    expect(taskTargets([asked], t)).toEqual([]);
    expect(pendingTasks([asked], t).length).toBe(1);
    const answered = { ...asked, answer: { choice: "A", at: now, by: "human" as const } };
    expect(taskTargets([answered], t).length).toBe(1);
    expect(taskTargets([answered], t)[0]?.decision).toEqual({ by: "human", at: now });
    expect(settled(answered)).toBe(false);
    expect(settled({ ...base, ball: "done" })).toBe(true);
  });
});

describe("watermark", () => {
  it("defaults to 14 days and only moves forward", () => {
    const { mkdtempSync } = require("node:fs");
    const ledger = `${mkdtempSync(`${process.env.TMPDIR ?? "/tmp"}/tasks-`)}/tasks`;
    const t = Date.parse("2026-11-24T00:00:00Z");
    expect(readWatermark(ledger, t)).toBe(new Date(t - LOOKBACK_MS).toISOString());
    expect(advance(ledger, "2026-11-20T00:00:00Z", t)).toBe("2026-11-20T00:00:00Z");
    expect(advance(ledger, "2026-11-19T00:00:00Z", t)).toBe("2026-11-20T00:00:00Z");
    expect(() => advance(ledger, "2026-12-01T00:00:00Z", t)).toThrow();
  });
});

describe("triage and cards", () => {
  it("queues triage threads and maps them to board columns", () => {
    const row = merge([], [I({ id: "slack:C01ABC:1794971997.292459", source: "slack", url: "https://x.slack.com/archives/C01ABC/p1794971997292459", ball: "triage" })], "2026-11-24T00:00:00Z").rows[0]!;
    expect(taskTargets([row]).length).toBe(1);
    expect(settled(row)).toBe(false);
    expect(taskCard(row)).toMatchObject({ kind: "review", status: "queued", repository: "slack/C01ABC", pr_number: 0 });
    expect(taskCard({ ...row, id: "jira:OPS2-8420", axis: "respond", ball: "theirs" })).toMatchObject({ kind: "authored", status: "mine_review_requested", repository: "jira/OPS2", pr_number: 8420 });
  });
});

describe("human hold", () => {
  it("keeps an unanswered question through new activity", () => {
    const base = merge([], [I()], "2026-11-24T00:00:00Z").rows[0]!;
    const asked: TaskRow = { ...base, ball: "human", question: "q" };
    const r = merge([asked], [I({ activity: "2", ball: "triage" })], "2026-11-24T01:00:00Z").rows[0]!;
    expect(r.ball).toBe("human");
    expect(r.question).toBe("q");
    expect(r.activity).toBe("2");
  });
});

describe("keyword rotation", () => {
  it("picks the least recently searched keywords and bounds the window to 24h", () => {
    const now = Date.parse("2026-11-24T12:00:00Z");
    const plan = keywordPlan(["a", "b", "c", "d"], { a: "2026-11-24T11:00:00Z", b: "2026-11-20T00:00:00Z" }, now, 2);
    expect(plan.map((p) => p.q)).toEqual(["c", "d"]);
    expect(plan[0]!.after).toBe("2026-11-23T12:00:00.000Z");
    const next = keywordPlan(["a", "b", "c", "d"], { a: "2026-11-24T11:00:00Z", b: "2026-11-20T00:00:00Z", c: "2026-11-24T12:00:00Z", d: "2026-11-24T12:00:00Z" }, now, 2);
    expect(next).toEqual([{ q: "b", after: "2026-11-23T12:00:00.000Z" }, { q: "a", after: "2026-11-24T11:00:00.000Z" }]);
  });
});

describe("intake follow-up", () => {
  it("gives a request intaken as theirs a follow-up timer", () => {
    const r = merge([], [I({ ball: "theirs", activity: "2026-11-24T00:00:00Z" })], "2026-11-24T00:00:00.000Z").rows[0]!;
    expect(r.follow_up_at).toBe("2026-11-26T00:00:00.000Z");
    expect(taskTargets([r], Date.parse("2026-11-26T00:00:01Z")).length).toBe(1);
  });
});

describe("my own unanswered ask", () => {
  const self = new Set(["me [bot]"]);
  const ask = { author: "me [bot]", at: "2026-12-10T00:00:00Z", text: "<@U2|Rei> review please" };
  it("is a thread of only my messages that mentions someone else", () => {
    expect(unansweredAsk([ask], self, ["U1"])).toBe(true);
    expect(unansweredAsk([{ ...ask, author: "U1" }], self, ["U1"])).toBe(true);
    expect(unansweredAsk([ask, { author: "Rei", at: "", text: "done" }], self, ["U1"])).toBe(false);
    expect(unansweredAsk([{ ...ask, text: "<@U1|me> note" }], self, ["U1"])).toBe(false);
    expect(unansweredAsk(undefined, self, ["U1"])).toBe(false);
  });
  it("wakes nobody until the timer, including after my own second message", () => {
    const at = Date.parse("2026-12-10T00:05:00Z");
    const first = merge([], [I({ axis: "respond", ball: "theirs", activity: ask.at })], new Date(at).toISOString()).rows;
    expect(taskTargets(first, at + 60 * 60_000)).toEqual([]);
    const again = merge(first, [I({ axis: "respond", ball: "theirs", activity: "2026-12-10T01:00:00Z" })], new Date(at + 3_600_000).toISOString()).rows;
    expect(taskTargets(again, at + FOLLOW_UP_MS)).toEqual([]);
    expect(taskTargets(again, at + 3_600_000 + FOLLOW_UP_MS).length).toBe(1);
  });
});

describe("taskTargets quiet window", () => {
  const row = (o: Partial<TaskRow>): TaskRow =>
    ({ id: "slack:C1:1.1", source: "slack", axis: "review", url: "u", title: "t", counterpart: "", ball: "triage", activity: "2026-12-10T00:00:00Z", intake_at: "2026-12-01T00:00:00Z", synced_at: "", ...o }) as TaskRow;
  const t0 = Date.parse("2026-12-10T00:00:00Z");
  it("waits for a moving conversation to pause before waking", () => {
    expect(taskTargets([row({})], t0 + QUIET_MS - 1)).toEqual([]);
    expect(taskTargets([row({})], t0 + QUIET_MS).length).toBe(1);
  });
  it("does not delay a review ask that names its PR", () => {
    expect(taskTargets([row({ prs: ["https://github.com/o/r/pull/1"] })], t0 + 1).length).toBe(1);
    expect(taskTargets([row({ prs: ["https://github.com/o/r/pull/1"], for: "someone" })], t0 + 1)).toEqual([]);
  });
  it("does not delay my ball", () => {
    expect(taskTargets([row({ ball: "mine" })], t0 + 1).length).toBe(1);
  });
});

describe("groups", () => {
  const T = (id: string, source: "slack" | "jira", links: string[] = [], o: Partial<TaskRow> = {}): TaskRow =>
    ({ id, source, axis: "review", url: "u", title: id, counterpart: "", ball: "mine", activity: "1", intake_at: "2026-11-24T00:00:00Z", synced_at: "", links, ...o }) as TaskRow;
  it("groups tasks that link each other or the same PR, led by Jira", () => {
    const rows = [
      T("slack:C1:1.1", "slack", ["https://x.atlassian.net/browse/PSIRT-1"]),
      T("jira:PSIRT-1", "jira"),
      T("slack:C2:2.2", "slack", ["https://github.com/o/r/pull/5"]),
      T("slack:C3:3.3", "slack", ["https://github.com/o/r/pull/5"], { intake_at: "2026-11-25T00:00:00Z" }),
      T("slack:C4:4.4", "slack"),
    ];
    const g = groups(rows);
    expect(g.get("slack:C1:1.1")).toEqual({ primary: "jira:PSIRT-1", members: ["slack:C1:1.1"] });
    expect(g.get("slack:C3:3.3")!.primary).toBe("slack:C2:2.2");
    expect(g.get("slack:C4:4.4")).toEqual({ primary: "slack:C4:4.4", members: [] });
    expect(taskTargets(rows).map((t) => t.url).sort()).toEqual(["jira:PSIRT-1", "slack:C2:2.2", "slack:C4:4.4"]);
    expect(taskCards(rows).length).toBe(3);
  });
  it("reopens a settled primary when a linked member gets new activity", () => {
    const rows = [T("jira:PSIRT-1", "jira", [], { ball: "theirs", follow_up_at: "2099-01-01T00:00:00Z" }), T("slack:C1:1.1", "slack", ["https://x.atlassian.net/browse/PSIRT-1"], { ball: "triage" })];
    expect(taskTargets(rows).map((t) => t.url)).toEqual(["jira:PSIRT-1"]);
  });
  it("reopens a primary waiting on a human when a linked member gets new activity", () => {
    const rows = [T("jira:PSIRT-1", "jira", [], { ball: "human", question: "q" }), T("slack:C1:1.1", "slack", ["https://x.atlassian.net/browse/PSIRT-1"], { ball: "triage" })];
    expect(taskTargets(rows).map((t) => t.url)).toEqual(["jira:PSIRT-1"]);
  });
});

describe("monotonic activity", () => {
  it("ignores an older activity seen by a later run", () => {
    const base = { ...merge([], [I({ activity: "2026-11-24T08:00:00Z" })], "2026-11-24T08:00:00Z").rows[0]!, ball: "done" as const };
    expect(merge([base], [I({ activity: "2026-11-24T07:00:00Z", ball: "triage" })], "2026-11-24T09:00:00Z").rows[0]!.ball).toBe("done");
    expect(merge([base], [I({ activity: "2026-11-24T09:00:00Z", ball: "triage" })], "2026-11-24T09:00:00Z").rows[0]!.ball).toBe("triage");
  });
});

describe("recent cursor", () => {
  it("keeps its own cursor bounded to a day and leaves the backfill cursor alone", () => {
    const { mkdtempSync } = require("node:fs");
    const ledger = `${mkdtempSync(`${process.env.TMPDIR ?? "/tmp"}/tasks-`)}/tasks`;
    const t = Date.parse("2026-11-24T12:00:00Z");
    expect(readWatermark(ledger, t, "slack", "recent")).toBe("2026-11-23T12:00:00.000Z");
    advance(ledger, "2026-11-20T00:00:00Z", t);
    advance(ledger, "2026-11-24T06:00:00Z", t, "slack", "recent");
    expect(readWatermark(ledger, t)).toBe("2026-11-20T00:00:00Z");
    expect(readWatermark(ledger, t, "slack", "recent")).toBe("2026-11-24T06:00:00Z");
    expect(readWatermark(ledger, t, "jira", "recent")).toBe("2026-11-23T12:00:00.000Z");
  });
});

describe("sources", () => {
  it("loads connectors from skills/sources and keeps existing id formats", () => {
    expect(loadSources().map((s) => s.name)).toEqual(["github", "jira", "slack"]);
    expect(idFromUrl("https://x.slack.com/archives/C01ABC/p1794971997292459")).toBe("slack:C01ABC:1794971997.292459");
    expect(idFromUrl("https://x.atlassian.net/browse/OPS2-8420?focusedCommentId=1")).toBe("jira:OPS2-8420");
    expect(idFromUrl("https://evil.example/browse/OPS2-8420")).toBeNull();
    expect(idFromUrl("http://x.atlassian.net/browse/OPS2-8420")).toBeNull();
    expect(idFromUrl("https://github.com/example-org/app/issues/12")).toBeNull();
  });
  it("accepts a new connector from its SOURCE.md alone", () => {
    const linear = parseSource(`---\nname: linear\nmcp: linear\nhosts: [linear.app]\nrecord: true\nid: '{scope}-{key}'\nurls:\n  - match: '/issue/(?<scope>[A-Z]+)-(?<key>\\d+)'\n---\n`);
    expect(sourceKey("https://linear.app/acme/issue/ENG-42/title", [linear])).toBe("linear:ENG-42");
    expect(cardRef("linear:ENG-42")).toEqual({ repository: "linear/ENG", number: 42 });
    expect(cardRef("slack:C01ABC:1794971997.292459")).toEqual({ repository: "slack/C01ABC", number: 0 });
  });
});

it("sourcePeople maps each person to their handle in that tool only", () => {
  const people: Person[] = [{ name: "a", ids: { slack: "a-s", github: "a-g" } }, { name: "b", ids: { slack: " " } }];
  expect(sourcePeople("slack", people)).toEqual([{ name: "a", id: "a-s" }]);
  expect(sourcePeople("jira", people)).toEqual([]);
});

describe("watched person's task", () => {
  const { checkWatchedOptions, decideTask, readTasks, writeTasks, WATCHED_OPTIONS, LEAVE, TAKE_OVER } = require("./tasks.ts");
  it("only asks whether to take it over", () => {
    expect(() => checkWatchedOptions({ for: "p" }, ["伝えた（推奨）", "不要"])).toThrow();
    expect(() => checkWatchedOptions({ for: "p" }, WATCHED_OPTIONS)).not.toThrow();
    expect(() => checkWatchedOptions({}, ["伝えた（推奨）", "不要"])).not.toThrow();
  });
  it("leaving it moves the ball to them; taking it over keeps the answer for the worker", () => {
    const { mkdtempSync } = require("node:fs");
    const ledger = `${mkdtempSync(`${process.env.TMPDIR ?? "/tmp"}/tasks-`)}/tasks`;
    const row = (id: string) => ({ id, source: "slack", axis: "review", url: `https://x.slack.com/archives/C1/p${id}`, title: "t", counterpart: "", activity: "2026-12-01T00:00:00Z", ball: "human", for: "p", question: "p 宛: 巻き取るか", options: WATCHED_OPTIONS, synced_at: "" });
    writeTasks(ledger, [row("1"), row("2")]);
    decideTask(ledger, "1", LEAVE);
    decideTask(ledger, "2", TAKE_OVER);
    const [a, b] = readTasks(ledger);
    expect([a.ball, a.question, Boolean(a.follow_up_at)]).toEqual(["theirs", undefined, true]);
    expect([b.ball, b.answer.choice]).toEqual(["human", TAKE_OVER]);
  });
});

describe("sync phases", () => {
  it("splits keyword searches into their own run", () => {
    const { mkdtempSync } = require("node:fs");
    const ledger = `${mkdtempSync(`${process.env.TMPDIR ?? "/tmp"}/tasks-`)}/tasks`;
    const src = loadSources().filter((s) => s.name === "slack");
    const main = syncPrompt(ledger, src, Date.now(), "main")!;
    expect(JSON.parse(main.slice(main.indexOf("["))).every((p: any) => p.keywords.length === 0)).toBe(true);
    const kw = syncPrompt(ledger, src, Date.now(), "keyword");
    if (kw) expect(JSON.parse(kw.slice(kw.indexOf("["))).every((p: any) => !("recent_from" in p) && !("people" in p))).toBe(true);
  });
});

describe("watched threads", () => {
  const r = (id: string, o: Partial<TaskRow> = {}) => ({ id, source: "slack", axis: "respond", url: `u${id}`, title: "t", counterpart: "", activity: `2026-12-0${id}T00:00:00Z`, ball: "theirs", ...o }) as TaskRow;
  it("re-reads open conversations of the source, newest first, mine only", () => {
    const rows = [r("1"), r("3"), r("2", { ball: "done" }), r("4", { via: "keyword" }), r("5", { for: "p" }), r("6", { source: "jira" })];
    expect(watchedThreads(rows, "slack")).toEqual(["u3", "u1"]);
    expect(watchedThreads(rows, "slack", 1)).toEqual(["u3"]);
  });
  it("puts them in the main run only", () => {
    const { mkdtempSync } = require("node:fs");
    const ledger = `${mkdtempSync(`${process.env.TMPDIR ?? "/tmp"}/tasks-`)}/tasks`;
    require("./tasks.ts").writeTasks(ledger, [r("1")]);
    const src = loadSources().filter((s) => s.name === "slack");
    const main = syncPrompt(ledger, src, Date.now(), "main")!;
    expect(JSON.parse(main.slice(main.indexOf("[")))[0].watch).toEqual(["u1"]);
    const mention = syncPrompt(ledger, src, Date.now(), "mention")!;
    expect(JSON.parse(mention.slice(mention.indexOf("[")))[0].watch).toBeUndefined();
  });
});

describe("excluded scopes", () => {
  it("drops items from excluded channels only", () => {
    const ex = (s: string) => new Set(s === "slack" ? ["CTEST"] : []);
    expect(excludedScope("slack:CTEST:1.2", ex)).toBe(true);
    expect(excludedScope("slack:COTHER:1.2", ex)).toBe(false);
    expect(excludedScope("jira:CTEST-1", ex)).toBe(false);
  });
  it("treats a trailing * as a prefix", () => {
    const ex = (s: string) => new Set(s === "slack" ? ["D*"] : s === "jira" ? ["SECSENS-*"] : []);
    expect(excludedScope("slack:D097R0CF90A:1.2", ex)).toBe(true);
    expect(excludedScope("slack:C01DZ41BKUM:1.2", ex)).toBe(false);
    expect(excludedScope("jira:SECSENS-14272", ex)).toBe(true);
    expect(excludedScope("jira:SECURITY-950", ex)).toBe(false);
  });
});

describe("ignoreReason", () => {
  const row = (o: Partial<TaskRow>): TaskRow => ({ id: "jira:SEC-1", source: "jira", axis: "respond", url: "https://x.atlassian.net/browse/SEC-1", title: "t", counterpart: "Alice", ball: "theirs", activity: "a", intake_at: "", synced_at: "", ...o });
  const none = () => false;
  const bots = new Set(["Jira"]);
  it("drops notification posters, watched people's waits and my unassigned filings", () => {
    expect(ignoreReason(row({ counterpart: "Jira", ball: "triage" }), bots, none)).toBe("ignored_counterpart");
    expect(ignoreReason(row({ for: "kaworu", axis: "review" }), bots, none)).toBe("watched_theirs");
    expect(ignoreReason(row({ counterpart: "未アサイン" }), bots, none)).toBe("unassigned_own");
    expect(ignoreReason(row({ counterpart: "" }), bots, none)).toBe("unassigned_own");
    expect(ignoreReason(row({}), bots, () => true)).toBe("excluded_scope");
  });
  it("keeps assigned waits, watched items needing a decision and my own review requests", () => {
    expect(ignoreReason(row({}), bots, none)).toBeNull();
    expect(ignoreReason(row({ for: "kaworu", ball: "human" }), bots, none)).toBeNull();
    expect(ignoreReason(row({ axis: "review", counterpart: "" }), bots, none)).toBeNull();
    expect(ignoreReason(row({ counterpart: "未アサイン", ball: "triage" }), bots, none)).toBeNull();
  });
  it("quiets waiting rows without source activity for task_stale_days", () => {
    const now = Date.parse("2026-12-03T00:00:00Z");
    const old = "2026-11-20T00:00:00Z", slackOld = String(Date.parse(old) / 1000);
    expect(ignoreReason(row({ activity: old }), bots, none, 7, now)).toBeNull();
    expect(ignoreReason(row({ activity: slackOld, ball: "human" }), bots, none, 7, now)).toBe("stale");
    expect(ignoreReason(row({ activity: old, ball: "human", answer: { choice: "x", at: "", by: "human" } }), bots, none, 7, now)).toBeNull();
    expect(ignoreReason(row({ activity: old, ball: "mine" }), bots, none, 7, now)).toBeNull();
    expect(ignoreReason(row({ activity: "2026-12-01T00:00:00Z" }), bots, none, 7, now)).toBeNull();
    expect(ignoreReason(row({ activity: old }), bots, none, 0, now)).toBeNull();
  });
});

describe("counterpartActivity", () => {
  const self = new Set(["me [bot]"]);
  const thread = [
    { author: "alice", at: "", text: "old" },
    { author: "alice", at: "2026-12-07T08:20:44Z", text: "ask" },
    { author: "me [bot]", at: "2026-12-07T08:21:26Z", text: "reply" },
  ];
  it("caps activity at the counterpart's newest message when I posted last", () => {
    expect(counterpartActivity("2026-12-07T08:21:26Z", thread, self)).toBe("2026-12-07T08:20:44Z");
  });
  it("keeps activity when the counterpart posted last, or self is unset", () => {
    const more = [...thread, { author: "alice", at: "2026-12-07T08:25:48Z", text: "again" }];
    expect(counterpartActivity("2026-12-07T08:25:48Z", more, self)).toBe("2026-12-07T08:25:48Z");
    expect(counterpartActivity("2026-12-07T08:21:26Z", thread, new Set())).toBe("2026-12-07T08:21:26Z");
    expect(counterpartActivity("2026-12-07T08:21:26Z", undefined, self)).toBe("2026-12-07T08:21:26Z");
  });
});

// formal/Formal/Group.lean: one request across a ticket (primary) and the Slack thread it was asked in (member).
describe("owed replies (Group.lean)", () => {
  const at = "2026-12-10T00:00:00Z";
  const T = (id: string, source: "slack" | "jira", o: Partial<TaskRow> = {}): TaskRow =>
    ({ id, source, axis: "review", url: "u", title: id, counterpart: "", ball: "mine", activity: "1", intake_at: at, synced_at: "", ...o }) as TaskRow;
  const ticket = T("jira:SEC-1", "jira", { ball: "theirs" });
  const thread = T("slack:C1:1.1", "slack", { links: ["https://x.atlassian.net/browse/SEC-1"] });
  const permalink = "https://x.slack.com/archives/C1/p1000000002000000?thread_ts=1.1&cid=C1";
  it("an exit probe never consumes a member, and only the group read by show can settle", () => {
    const dir = mkdtempSync(join(tmpdir(), "task-version-"));
    try {
      const path = join(dir, "tasks");
      const run = (command: string, ...args: string[]) => Bun.spawnSync([process.execPath, join(import.meta.dir, "tasks.ts"), command, ticket.id, "--ledger", path, ...args]);
      const show = () => JSON.parse(run("show").stdout.toString()).version;
      const verify = () => run("check", "--verify-only").exitCode;
      expect(verify()).not.toBe(0);
      expect(existsSync(join(dir, "review-factory.db"))).toBe(false);
      const fresh = { ...thread, ball: "triage" as const, activity: at };
      writeTasks(path, [ticket, fresh]);
      const initial = readTasks(path);
      const old = show();
      expect(old).toBeString();
      expect(verify()).toBe(1);
      expect(verify()).toBe(1);
      expect(readTasks(path)).toEqual(initial);
      expect(taskTargets(readTasks(path))).toHaveLength(1);
      writeTasks(path, [ticket, { ...fresh, activity: "2026-12-11T12:00:00Z" }]);
      const newer = readTasks(path);
      for (const args of [[], ["--seen", old]]) {
        expect(run("check", ...args).exitCode).toBe(1);
        expect(run("record", "--ball", "theirs", "--follow-up", "2099-01-01T00:00:00Z", ...args).exitCode).toBe(1);
        expect(readTasks(path)).toEqual(newer);
      }
      expect(verify()).toBe(1);
      expect(run("check", "--seen", show()).exitCode).toBe(0);
      const covered = readTasks(path);
      expect(covered[1]).toMatchObject({ ball: "theirs", owes: { to: ticket.id } });
      expect(verify()).toBe(0);
      expect(run("check", "--seen", show()).exitCode).toBe(0);
      expect(readTasks(path)).toEqual(covered);
      expect(taskTargets(covered)).toHaveLength(0);
      const due = { ...covered[1]!, follow_up_at: at };
      writeTasks(path, [ticket, due]);
      expect(verify()).toBe(1);
      expect(readTasks(path)[1]?.follow_up_at).toBe(at);
      expect(run("record", "--seen", show(), "--ball", "theirs", "--follow-up", "2099-01-01T00:00:00Z").exitCode).toBe(0);
      expect(verify()).toBe(0);
      expect(taskTargets(readTasks(path))).toHaveLength(0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("a link added by record cannot cover a thread absent from show", () => {
    const dir = mkdtempSync(join(tmpdir(), "task-link-"));
    try {
      const path = join(dir, "tasks");
      const member = { ...thread, links: [], ball: "triage" as const, activity: at };
      writeTasks(path, [ticket, member]);
      const run = (...args: string[]) => Bun.spawnSync([process.execPath, join(import.meta.dir, "tasks.ts"), ...args, "--ledger", path]);
      const seen = JSON.parse(run("show", ticket.id).stdout.toString()).version;
      expect(run("record", ticket.id, "--seen", seen, "--link", permalink, "--ball", "theirs", "--follow-up", "2099-01-01T00:00:00Z").exitCode).toBe(0);
      expect(run("check", ticket.id, "--verify-only").exitCode).toBe(1);
      expect(readTasks(path)[1]?.ball).toBe("triage");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("GR2: grouping keeps a conversation open with a reply owed, and closes the rest", () => {
    const rows = settleMembers([ticket, thread, T("slack:C2:2.2", "slack", { via: "keyword", links: ["https://x.atlassian.net/browse/SEC-1"] })], "jira:SEC-1", at);
    const m = rows.find((r) => r.id === "slack:C1:1.1")!;
    expect(m.ball).toBe("theirs");
    expect(m.owes).toEqual({ to: "jira:SEC-1", since: at });
    expect(m.follow_up_at).toBeTruthy();
    expect(rows.find((r) => r.id === "slack:C2:2.2")!.ball).toBe("done");
  });
  it("GR3/GR4: an owed member and its primary cannot be closed before the reply", () => {
    const rows = settleMembers([ticket, thread], "jira:SEC-1", at);
    expect(closeBlocker(rows, "slack:C1:1.1")).toContain("owes a reply");
    expect(closeBlocker(rows, "jira:SEC-1")).toContain("slack:C1:1.1");
  });
  it("GR5: new Slack activity reopens triage and keeps the owed reply; a sync reporting done does not close it", () => {
    const [, m] = settleMembers([ticket, thread], "jira:SEC-1", at);
    const moved = merge([m!], [{ ...I({ id: m!.id, source: "slack", url: permalink, ball: "triage", activity: "2" }) }], at).rows[0]!;
    expect(moved.ball).toBe("triage");
    expect(moved.owes).toBeTruthy();
    expect(merge([m!], [I({ id: m!.id, source: "slack", url: permalink, ball: "done", activity: "1" })], at).rows[0]!.ball).toBe("theirs");
  });
  it("GR3/GR6: every supplied PR must be merged even with a note", () => {
    const [, m] = settleMembers([ticket, thread], "jira:SEC-1", at);
    const pr = "https://github.com/o/r/pull/5";
    expect(() => applyReply(m!, permalink, [pr], () => false, at)).toThrow("not merged");
    expect(() => applyReply(m!, permalink, [pr, pr + "1"], (u) => u === pr, at, "done")).toThrow("not merged");
    expect(() => applyReply(m!, permalink, ["invalid"], () => true, at, "done")).toThrow("--pr");
    expect(() => applyReply(m!, "https://x.slack.com/archives/C9/p1000000003000000", [pr], () => true, at)).toThrow("thread");
    const done = applyReply(m!, permalink, [pr], () => true, at);
    expect(done).toMatchObject({ ball: "done", owes: undefined, replied: { url: permalink, at, prs: [pr] } });
    expect(closeBlocker([ticket, done], "jira:SEC-1")).toBeNull();
    expect(() => applyReply(done, permalink, [pr], () => true, at)).toThrow("owes no reply");
  });
  it("GR3/GR4/GR6: a documented resolution without a PR still requires a reply in the same thread", () => {
    const [, m] = settleMembers([ticket, thread], ticket.id, at);
    const noGitHub = () => { throw new Error("unexpected GitHub read"); };
    for (const note of [undefined, "   "]) expect(() => applyReply(m!, permalink, [], noGitHub, at, note)).toThrow("--note");
    const note = "Access confirmed in the role assignment log";
    expect(() => applyReply(m!, "https://x.slack.com/archives/C9/p1000000003000000", [], noGitHub, at, note)).toThrow("thread");
    const done = applyReply(m!, permalink, [], noGitHub, at, "  " + note + " ");
    expect(done).toMatchObject({ ball: "done", owes: undefined, replied: { url: permalink, at, prs: [], note } });
    expect(closeBlocker([ticket, done], ticket.id)).toBeNull();
  });
  it("GR1: a thread where nobody asked me owes no reply, and a debt recorded there is dropped", () => {
    const no = () => false, unknown = () => undefined;
    expect(settleMembers([ticket, thread], "jira:SEC-1", at, no)[1]).toMatchObject({ ball: "done", owes: undefined });
    expect(settleMembers([ticket, thread], "jira:SEC-1", at, unknown)[1]!.owes).toBeTruthy();
    const owed = settleMembers([ticket, thread], "jira:SEC-1", at);
    const r = releaseUnasked(owed, no);
    expect(r.released).toEqual(["slack:C1:1.1"]);
    expect(r.rows[1]).toMatchObject({ ball: "done", owes: undefined, follow_up_at: undefined });
    expect(closeBlocker(r.rows, "jira:SEC-1")).toBeNull();
    expect(releaseUnasked([ticket, { ...owed[1]!, ball: "triage" }], no).rows[1]).toMatchObject({ ball: "triage", owes: undefined });
    expect(releaseUnasked(owed, unknown).released).toEqual([]);
  });
  it("counts only someone else's mention of me, or a DM, as an ask", () => {
    const self = new Set(["me [bot]"]), ids = ["UME", "S1"], m = (author: string, text: string) => ({ author, text });
    expect(askedOfMe("slack:C1:1.1", [m("Rei", "I think we can skip this"), m("me [bot]", "<@UME> merged")], self, ids)).toBe(false);
    expect(askedOfMe("slack:C1:1.1", [m("Rei", "<@UME|me> can you look?")], self, ids)).toBe(true);
    expect(askedOfMe("slack:C1:1.1", [m("Rei", "<!subteam^S1> can you look?")], self, ids)).toBe(true);
    expect(askedOfMe("slack:D1:1.1", [], self, ids)).toBe(true);
    expect(askedOfMe("slack:C1:1.1", [], self, ids)).toBeUndefined();
    expect(askedOfMe("jira:SEC-1", [m("Rei", "x")], self, ids)).toBeUndefined();
  });
  it("GR7: an owed reply whose timer fired wakes the primary", () => {
    const rows = [ticket, { ...thread, ball: "theirs" as const, owes: { to: "jira:SEC-1", since: at }, follow_up_at: "2026-12-01T00:00:00Z" }];
    expect(taskTargets(rows, Date.parse(at)).map((t) => t.url)).toEqual(["jira:SEC-1"]);
  });
});

describe("slackInvolved", () => { const test = it;
  const ids = new Set(["UME", "S123"]), none = new Set<string>();
  const msg = (author: string, text: string) => ({ author, at: "2026-12-14T00:00:00Z", text });
  test("a thread that never names me is not mine", () => {
    expect(slackInvolved("slack:C1:1.1", [msg("B06BZFGERLY", "重複課金を確認してください <@UOTHER>")], ids, none, none)).toBe(false);
  });
  test("a missing thread is not evidence", () => {
    expect(slackInvolved("slack:C1:1.1", undefined, ids, none, none)).toBe(false);
  });
  test("a mention of me or my group, or my own message, makes it mine", () => {
    expect(slackInvolved("slack:C1:1.1", [msg("U2", "<@UME> 見てください")], ids, none, none)).toBe(true);
    expect(slackInvolved("slack:C1:1.1", [msg("U2", "<!subteam^S123|@sec> 見てください")], ids, none, none)).toBe(true);
    expect(slackInvolved("slack:C1:1.1", [msg("hikae", "返信")], ids, none, new Set(["hikae"]))).toBe(true);
  });
  test("DMs and alert channels are mine without a mention", () => {
    expect(slackInvolved("slack:D1:1.1", undefined, ids, none, none)).toBe(true);
    expect(slackInvolved("slack:C9:1.1", undefined, ids, new Set(["C9"]), none)).toBe(true);
  });
  test("an uninvolved row leaves the inbox", () => {
    expect(ignoreReason({ id: "slack:C1:1.1", source: "slack", axis: "review", url: "u", title: "t", counterpart: "bot", ball: "theirs", activity: "1", intake_at: "", synced_at: "", involved: false } as any, new Set(), () => false, 0)).toBe("not_involved");
  });
});

describe("ownEditCapped", () => {
  const old = { activity: "2026-12-16T03:03:00Z", recorded_at: "2026-12-16T03:21:00Z" };
  it("keeps an unthreaded edit made before the worker's record from waking the task", () => {
    expect(ownEditCapped("2026-12-16T12:20+0900", false, old)).toBe(old.activity);
  });
  it("wakes on unthreaded activity after the record", () => {
    expect(ownEditCapped("2026-12-16T03:30:00Z", false, old)).toBe("2026-12-16T03:30:00Z");
  });
  it("leaves threaded activity to counterpartActivity and rows never recorded", () => {
    expect(ownEditCapped("2026-12-16T03:20:00Z", true, old)).toBe("2026-12-16T03:20:00Z");
    expect(ownEditCapped("2026-12-16T03:20:00Z", false, { activity: old.activity })).toBe("2026-12-16T03:20:00Z");
  });
});

describe("recheck of open questions", () => {
  const t = Date.parse("2026-12-16T00:00:00Z");
  const q = { ...(merge([], [I({ activity: "2026-12-15T00:00:00Z" })], now).rows[0]!), ball: "human", question: "q?", options: ["A"] } as TaskRow;
  it("reads an unanswered question again once RECHECK_MS passed", () => {
    expect(taskTargets([{ ...q, rechecked_at: "2026-12-15T00:00:00Z" }], t)).toEqual([]);
    expect(taskTargets([{ ...q, rechecked_at: "2026-12-13T00:00:00Z" }], t)[0]!.priority).toBe(75);
    expect(taskTargets([q], t).length).toBe(1);
  });
  it("backs off rechecks that find the activity unchanged and resets on new activity", () => {
    const at = "2026-12-12T00:00:00Z";
    const first = restartRecheck({ ...q, recheck_activity: undefined }, at);
    expect(first.recheck_streak).toBe(0);
    const again = restartRecheck(first, at);
    expect(again.recheck_streak).toBe(1);
    // 4 days after an unchanged recheck: not yet due (2 days would have been).
    expect(quietRechecks([again], Date.parse(at) + RECHECK_MS + 1)).toEqual([]);
    expect(quietRechecks([again], Date.parse(at) + 2 * RECHECK_MS + 1)).toEqual([q.id]);
    const capped = { ...again, recheck_streak: 9 };
    expect(quietRechecks([capped], Date.parse(at) + 8 * RECHECK_MS - 1)).toEqual([]);
    expect(quietRechecks([capped], Date.parse(at) + 8 * RECHECK_MS + 1)).toEqual([q.id]);
    const moved = { ...again, activity: "2026-12-14T00:00:00Z" };
    expect(taskTargets([moved], Date.parse(moved.activity) + QUIET_MS)).toHaveLength(1);
    expect(restartRecheck(moved, at)).toMatchObject({ recheck_streak: 0, rechecks: 1 });
  });
  it("records a due recheck of an unchanged source without starting a worker", () => {
    const quiet = restartRecheck(q, "2026-12-13T00:00:00Z");
    expect(taskTargets([quiet], t)).toEqual([]);
    expect(quietRechecks([quiet], t)).toEqual([quiet.id]);
    expect(quietRechecks([{ ...quiet, rechecked_at: "2026-12-15T00:00:00Z" }], t)).toEqual([]);
    const moved = { ...quiet, activity: "2026-12-15T12:00:00Z" };
    expect(taskTargets([moved], t).length).toBe(1);
    expect(quietRechecks([moved], t)).toEqual([]);
    expect(quietRechecks([{ ...quiet, evaluated_activity: undefined }], t)).toEqual([]);
  });
  it("keeps new activity visible through duplicate sync and waits only for quiet", () => {
    const spent = { ...restartRecheck(q, now), rechecks: 5, recheck_streak: 3 };
    const incoming = I({ activity: new Date(t).toISOString(), summary: "resolved?", ball: "done" });
    const row = merge([spent], [incoming, incoming], now).rows[0]!;
    expect(row).toMatchObject({ ball: "human", question: "q?", options: ["A"], summary: "resolved?", rechecks: 0, recheck_streak: 0 });
    expect(pendingTasks([row], t)).toHaveLength(1);
    expect(taskTargets([row], t + QUIET_MS - 1)).toEqual([]);
    expect(taskTargets([row], t + QUIET_MS)).toHaveLength(1);
    expect(quietRechecks([row], t + QUIET_MS)).toEqual([]);
  });
  it("binds answers to the displayed task question, including legacy rows and repeated text", () => {
    const path = join(mkdtempSync(join(tmpdir(), "question-")), "tasks");
    const id = (r: TaskRow) => pendingTasks([r], t)[0]!.question_id;
    const old = id(q);
    const replaced = dispatchQuestion(q, "changed?", ["A"], now);
    const sameText = dispatchQuestion(replaced, q.question!, ["A"], now);
    writeTasks(path, [sameText]);
    const reply = (key: string) => decideTask(path, q.id, "A", false, "human", key);
    expect(() => reply(old)).toThrow("stale");
    expect(() => reply(id(replaced))).toThrow("stale");
    expect(readTasks(path)[0]?.answer).toBeUndefined();
    expect(reply(id(sameText)).answer?.choice).toBe("A");
    expect(() => reply(id(sameText))).toThrow("stale");
  });
  it("counts a new question from zero and requires a worker even on legacy quiet rows", () => {
    const spent = { ...restartRecheck(q, now), rechecks: 5 };
    expect(dispatchQuestion(spent, q.question!, ["A"], now)).toBe(spent);
    for (const row of [dispatchQuestion(spent, "different?", ["A"], now),
      dispatchQuestion(spent, q.question!, ["B"], now),
      dispatchQuestion({ ...spent, answer: { choice: "A", at: now, by: "human" } }, q.question!, ["A"], now)]) {
      expect(row.rechecks).toBe(0);
      expect(quietRechecks([row], t)).toEqual([]);
      expect(taskTargets([row], t)).toHaveLength(1);
    }
    const legacy = { ...spent, evaluated_activity: undefined };
    expect(taskTargets([legacy], t)).toHaveLength(1);
    expect(restartRecheck(legacy, now).rechecks).toBe(1);
  });
  it("does not count the queue's automatic exit probe as an evaluation", () => {
    const dir = mkdtempSync(join(tmpdir(), "task-check-"));
    try {
      const path = join(dir, "tasks");
      writeTasks(path, [dispatchQuestion(q, "changed?", ["A"], now)]);
      const check = (...args: string[]) => Bun.spawnSync([process.execPath, join(import.meta.dir, "tasks.ts"), "check", q.id, "--ledger", path, ...args]);
      expect(check("--verify-only").exitCode).toBe(1);
      expect(readTasks(path)[0]!.rechecks).toBe(0);
      expect(check().exitCode).toBe(0);
      expect(check("--verify-only").exitCode).toBe(0);
      expect(readTasks(path)[0]!.rechecks).toBe(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("leaves held and answered questions to their own flow", () => {
    expect(taskTargets([{ ...q, answer: { choice: "Hold", at: now, by: "human" } }], t)).toEqual([]);
  });
  it("keeps an unchanged question without another worker or notification after any number of intervals", () => {
    const old = { ...restartRecheck(q, "2026-12-13T00:00:00Z"), rechecks: 100 };
    expect(taskTargets([old], t)).toEqual([]);
    expect(quietRechecks([old], t)).toEqual([old.id]);
    expect(restartRecheck(old, now)).toMatchObject({ ball: "human", question: q.question, rechecks: 101 });
  });
});

describe("selfNamesIn", () => {
  const thread = [
    { author: "Rei", at: "2026-12-17T03:18:41Z", text: "<@U1|me [ai]> please review" },
    { author: "me [ai]", at: "2026-12-17T03:31:59Z", text: "<@U2|Rei> done" },
  ];
  it("a renamed self poster named in a mention caps activity at the counterpart", () => {
    const self = selfNamesIn(thread, new Set(["me [old]"]), ["U1"]);
    expect(self.has("me [ai]")).toBe(true);
    expect(counterpartActivity("2026-12-17T03:31:59Z", thread, self)).toBe("2026-12-17T03:18:41Z");
  });
  it("mentions of other people do not become self", () => {
    expect(selfNamesIn(thread, new Set(), ["U1"]).has("Rei")).toBe(false);
  });
});

describe("backoffFollowUp", () => {
  it("keeps own CI, apply and merge deadlines through repeated records and resumes normal reminder timing", () => {
    const dir = mkdtempSync(join(tmpdir(), "delivery-wait-")), path = join(dir, "tasks");
    const id = "jira:PROJ-1", due = "2026-12-01T01:00:00Z", at = Date.parse(due);
    const record = (...args: string[]) => Bun.spawnSync([process.execPath, join(import.meta.dir, "tasks.ts"), "record", id,
      "--ledger", path, "--ball", "theirs", "--follow-up", due, ...args]);
    try {
      writeTasks(path, [{ ...merge([], [I()], new Date(now).toISOString()).rows[0]!, ball: "theirs", followed_activity: "1", follow_ups: 4 }]);
      for (const wait of ["ci", "ci", "apply", "merge"]) {
        expect(record("--wait-for", wait, "--note", "previous check verified").exitCode).toBe(0);
        const rows = readTasks(path);
        expect(rows[0]).toMatchObject({ wait_for: wait, follow_up_at: due });
        expect(taskTargets(rows, at - 1)).toHaveLength(0);
        expect(taskTargets(rows, at).map((t) => t.url)).toEqual([id]);
      }
      expect(record("--wait-for", "review").exitCode).not.toBe(0);
      expect(record().exitCode).toBe(1);
      expect(record("--note", "merge confirmed").exitCode).toBe(0);
      expect(readTasks(path)[0]).toMatchObject({ follow_up_at: due, follow_ups: 0 });
      expect(readTasks(path)[0]!.wait_for).toBeUndefined();
      expect(record().exitCode).toBe(0);
      expect(readTasks(path)[0]!.follow_ups).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const now = Date.parse("2026-12-17T01:00:00Z");
  const fu = "2026-12-18T01:00:00Z";
  it("keeps the worker's timer on a first wait or after new activity", () => {
    expect(backoffFollowUp({ ball: "mine", activity: "a" }, fu, now)).toEqual({ follow_up_at: fu, followed_activity: "a", follow_ups: 0 });
    expect(backoffFollowUp({ ball: "theirs", activity: "b", followed_activity: "a", follow_ups: 3 }, fu, now).follow_ups).toBe(0);
  });
  it("doubles the floor while the source stays unchanged, capped at 16x", () => {
    const r = { ball: "theirs" as const, activity: "a", followed_activity: "a" };
    expect(backoffFollowUp({ ...r, follow_ups: 0 }, fu, now).follow_up_at).toBe(new Date(now + 2 * FOLLOW_UP_MS).toISOString());
    expect(backoffFollowUp({ ...r, follow_ups: 1 }, fu, now).follow_up_at).toBe(new Date(now + 4 * FOLLOW_UP_MS).toISOString());
    expect(backoffFollowUp({ ...r, follow_ups: 9 }, fu, now).follow_up_at).toBe(new Date(now + 16 * FOLLOW_UP_MS).toISOString());
  });
  it("keeps a later timer the worker chose", () => {
    const later = "2027-03-01T00:00:00Z";
    expect(backoffFollowUp({ ball: "theirs", activity: "a", followed_activity: "a", follow_ups: 0 }, later, now).follow_up_at).toBe(later);
  });
});

describe("connector blocked", () => {
  const sources = ["github", "jira", "slack"];
  it("classifies unreachable-connector notes by the source named next to the failure", () => {
    expect(blockedSource("認証・アクセス不足: Slack MCPツールがこの実行環境に公開されておらず", "jira", sources)).toBe("slack");
    expect(blockedSource("Jira API token 未設定で本文を読めず、Jira MCP も利用不可。", "slack", sources)).toBe("jira");
    expect(blockedSource("Slack依頼スレッドを確認。Google Drive MCPがこの実行環境に無くDDを読めない", "slack", sources)).toBe("google-drive");
    expect(blockedSource("この実行環境に Google Docs/Drive コネクタがなく文書を読めない", "jira", sources)).toBe("google-docs");
    expect(blockedSource("Google Drive / Docs / Sheets コネクタがこのセッションにありません", "jira", sources)).toBe("google-drive");
    expect(blockedSource("Atlassian Jira MCP が利用できない", "slack", sources)).toBe("jira");
    expect(blockedSource("Jira コネクタで確認済み。相手の返信がない", "jira", sources)).toBeNull();
    expect(blockedSource("返信済み。相手の確認待ち", "slack", sources)).toBeNull();
  });
  it("sends blocked tasks again once their source answered a sync, and only those", () => {
    const row = (id: string, x: Partial<TaskRow>) => ({ id, source: "slack", ball: "human", ...x }) as TaskRow;
    const rows = [
      row("a", { blocked_on: { source: "slack", since: "x" }, ball: "mine" }),
      row("b", { note: "認証/アクセス待ち: Slack MCP がこの実行環境で利用できず", question: "q" }),
      row("c", { note: "Jira MCP も利用不可" }),
      row("d", { note: "Slack MCP unavailable", ball: "done" }),
    ];
    expect(releaseBlocked(rows, "slack", sources)).toEqual(["a", "b"]);
    expect(rows[1]).toMatchObject({ ball: "mine", question: undefined, blocked_on: undefined });
    expect(releaseBlocked(rows, "slack", sources)).toEqual([]); // the release note itself never re-matches
  });
  it("resends a task blocked again on the same activity once a day", () => {
    const at = Date.parse("2026-12-01T00:00:00Z"), blocked = { source: "jira", since: "x" };
    const r = { id: "a", source: "jira", ball: "mine", activity: "1", blocked_on: blocked } as TaskRow;
    expect(releaseBlocked([r], "jira", sources, at)).toEqual(["a"]);
    r.blocked_on = blocked;
    expect(releaseBlocked([r], "jira", sources, at + 3_600_000)).toEqual([]);
    expect(r.blocked_on).toEqual(blocked);
    expect(releaseBlocked([{ ...r, activity: "2" }], "jira", sources, at + 3_600_000)).toEqual(["a"]);
    expect(releaseBlocked([r], "jira", sources, at + 86_400_000)).toEqual(["a"]);
  });
  it("resends a task waiting on a tool without a connector after a day, on any sync", () => {
    const since = "2026-12-01T00:00:00Z", at = Date.parse(since);
    const r = { id: "a", source: "jira", ball: "mine", activity: "1", blocked_on: { source: "doc-viewer", since } } as TaskRow;
    expect(releaseBlocked([r], "jira", sources, at + 3_600_000)).toEqual([]);
    expect(releaseBlocked([r], "slack", sources, at + 86_400_000)).toEqual(["a"]);
    expect(r).toMatchObject({ ball: "mine", blocked_on: undefined });
  });
  it("backs off resends for a tool no sync can prove, until the source moves", () => {
    const day = 86_400_000, at = Date.parse("2026-12-01T00:00:00Z");
    const r = { id: "a", source: "jira", ball: "mine", activity: "1" } as TaskRow;
    const sent: number[] = [];
    for (let d = 0; d <= 12; d++) {
      if (!r.blocked_on) r.blocked_on = { source: "doc-viewer", since: new Date(at + d * day).toISOString() };
      if (releaseBlocked([r], "jira", sources, at + d * day).length) { sent.push(d); r.blocked_on = { source: "doc-viewer", since: new Date(at + d * day).toISOString() }; }
    }
    expect(sent).toEqual([1, 2, 4, 8, 12]);
    r.activity = "2";
    expect(releaseBlocked([r], "jira", sources, at + 13 * day)).toEqual(["a"]);
    expect(r.released?.count).toBe(1);
  });
  it("parks on the missing document viewer even when the worker names the task's own source", () => {
    const dir = mkdtempSync(join(tmpdir(), "blocked-")), path = join(dir, "tasks");
    const run = (id: string, ...a: string[]) => Bun.spawnSync([process.execPath, join(import.meta.dir, "tasks.ts"), "record", id, "--ledger", path, ...a]).stdout.toString();
    writeTasks(path, ["jira:X-1", "jira:X-2"].map((id) => ({ ...merge([], [I()], now).rows[0]!, id, source: "jira" })));
    const note = "Google Drive MCPがなく、リンク先を読めない";
    expect(run("jira:X-1", "--ball", "mine", "--blocked-on", "jira", "--note", note)).toContain("google-drive");
    expect(run("jira:X-2", "--ball", "theirs", "--follow-up", "2026-12-24T01:00:00Z", "--note", note)).toContain("theirs");
    rmSync(dir, { recursive: true, force: true });
  });
  it("reads each source's excluded scopes once per pass", () => {
    const read: string[] = [];
    const f = scopeFilter((s) => (read.push(s), new Set(["C1"])));
    expect(["slack:C1:1", "slack:C2:1", "jira:X-1"].map(f)).toEqual([true, false, false]);
    expect(read).toEqual(["slack", "jira"]);
  });
  it("keeps blocked tasks away from workers", () => {
    const r = { ...merge([], [I()], now).rows[0]!, ball: "mine", blocked_on: { source: "jira", since: now } } as TaskRow;
    expect(taskTargets([r], Date.parse(now))).toEqual([]);
    expect(settled(r)).toBe(true); // recording the block is a finished run, not a failed one
    expect(settled({ ...r, blocked_on: undefined })).toBe(false);
  });
});

it("a request's PR states cover every PR its group names, once each", () => {
  const pr = (n: number) => `https://github.com/acme/app/pull/${n}`;
  const seen: string[] = [];
  const states = prStates([{ prs: [pr(1)], links: [pr(1), "https://acme.atlassian.net/browse/X-1"] }, { reviews: [pr(2)] }], (url) => {
    seen.push(url);
    return { url, state: url === pr(1) ? "MERGED" : "OPEN" };
  });
  expect(seen).toEqual([pr(1), pr(2)]);
  expect(states.map((s) => s.state)).toEqual(["MERGED", "OPEN"]);
});

import { plan } from "./queue.ts";
import { owedTasks } from "../../skills/doctor/doctor.ts";

describe("group completion across worker and sync transitions", () => {
  const at = "2026-12-01T01:00:00Z", later = "2026-12-03T01:00:00Z";
  const primary: TaskRow = { id: "jira:SEC-1", source: "jira", axis: "review", counterpart: "dev", url: "https://x.atlassian.net/browse/SEC-1",
    activity: at, ball: "done", intake_at: at, synced_at: later, title: "ticket" };
  const member: TaskRow = { ...primary, id: "slack:C1:1.1", source: "slack", url: "https://x.slack.com/archives/C1/p1000000002000000?thread_ts=1.1&cid=C1",
    ball: "human", question: "q", options: ["A"], links: [primary.url], rechecked_at: at };
  const answered: TaskRow = { ...member, answer: { choice: "A", at, by: "human" } };
  const run = (path: string, ...args: string[]) => Bun.spawnSync([process.execPath, join(import.meta.dir, "tasks.ts"), ...args, "--ledger", path]);
  const withTasks = (rows: TaskRow[], check: (path: string) => void) => {
    const dir = mkdtempSync(join(tmpdir(), "task-guard-"));
    try {
      const path = join(dir, "tasks");
      writeTasks(path, structuredClone(rows));
      check(path);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  };
  it("retains a linked apply wait through group checks, source closure and the primary finishing", () => {
    const pr = "https://github.com/example-org/iac/pull/1";
    const p: TaskRow = { ...primary, links: [pr], ball: "theirs", follow_up_at: later };
    const m: TaskRow = { ...p, id: "jira:SEC-2", url: primary.url + "2", wait_for: "apply", follow_up_at: at };
    const rows = [p, m];
    expect(taskTargets(rows, Date.parse(at) - 1)).toEqual([]);
    expect(taskTargets(rows, Date.parse(at)).map(t => t.url)).toEqual([p.id]);
    expect(closeBlocker(rows, p.id)).toContain("apply");
    expect(settleMembers(rows, p.id, later)[1]).toEqual(m);
    expect(merge(rows, [{ ...m, ball: "done", activity: later }], later).rows[1].wait_for).toBe("apply");
    expect(merge(rows, [{ ...p, ball: "done", activity: later }], later).rows[0].ball).toBe("theirs");
    withTasks(rows, path => {
      const save = (id: string, ...args: string[]) => run(path, "record", id, "--ball", "done", "--seen", groupVersion(readTasks(path), id), ...args).exitCode;
      expect(save(p.id, "--note", "merged")).toBe(1);
      expect(save(m.id)).toBe(1);
      expect(save(m.id, "--note", "apply run 123 succeeded for the merge")).toBe(0);
      expect(save(p.id, "--note", "verified the release")).toBe(0);
    });
  });
  it("rejects a review before writing either ledger while an answer still needs recording", () => {
    withTasks([answered], path => {
      const result = run(path, "review", answered.id, "--pr", "https://github.com/example-org/x/pull/1",
        "--asked", "review this", "--seen", groupVersion([answered], answered.id));
      expect(result.exitCode).toBe(1);
      expect(result.stderr.toString()).toContain("record an answer");
      expect(readTasks(path)[0]).toEqual(answered);
    });
  });
  it("versions work changes across the group, independent of bookkeeping and object key order", () => {
    const version = (patch: Partial<TaskRow>) => groupVersion([primary, { ...member, ...patch }], primary.id);
    expect(version({ synced_at: at, progress_at: later })).toBe(version({}));
    for (const change of [{ ball: "mine" as const }, { review_asks: ["pr"] }, { reviews: ["pr"] }, { review_pending: true },
      { blocked_on: { source: "jira", since: at } }, { follow_up_at: at }, { owes: { to: primary.id, since: at } }, { answer: answered.answer }])
      expect(version(change)).not.toBe(version({}));
  });
  it("rejects closing an old-format review wait even with a fresh version and after changing ball", () => {
    const waiting: TaskRow = { ...primary, ball: "theirs", reviews: ["pr"], review_asked_by: "ask" };
    withTasks([waiting], path => {
      const seen = () => groupVersion(readTasks(path), primary.id);
      const old = seen();
      const record = (ball: string, version: string) => run(path, "record", primary.id, "--ball", ball, "--note", "resolved", "--seen", version);
      expect(record("done", old).exitCode).toBe(1);
      expect(record("mine", old).exitCode).toBe(0);
      expect(readTasks(path)[0].review_pending).toBe(true);
      expect(record("done", seen()).exitCode).toBe(1);
      expect(record("mine", old).exitCode).toBe(1);
    });
  });
  it("a linked question stays visible and its answer wakes a done primary until explicitly consumed", () => {
    expect(pendingTasks([primary, member], Date.parse(at)).map(r => r.id)).toEqual([member.id]);
    for (const m of [member, answered]) {
      expect(closeBlocker([primary, m], primary.id)).toContain(m.id);
      expect(settleMembers([primary, m], primary.id, later)[1]).toEqual(m);
      expect(merge([m], [{ ...m, ball: "done", activity: later }], later).rows[0].answer).toEqual(m.answer);
    }
    expect(taskTargets([primary, answered], Date.parse(at))[0]).toMatchObject({ url: primary.id, decision: { at, by: "human" } });
    expect([...owedTasks([primary, answered], Date.parse(later))]).toEqual([[primary.id, { source: "task", status: "done", since: new Date(at).toISOString() }]]);
    withTasks([primary, answered], path => {
      const seen = groupVersion(readTasks(path), primary.id);
      expect(run(path, "check", primary.id, "--verify-only").exitCode).toBe(1);
      expect(run(path, "check", primary.id, "--seen", seen).exitCode).toBe(1);
      expect(run(path, "record", primary.id, "--ball", "done", "--note", "resolved", "--seen", seen).exitCode).toBe(1);
      expect(readTasks(path)[1]).toMatchObject(answered);
      expect(run(path, "record", member.id, "--ball", "theirs", "--follow-up", later, "--seen", seen).exitCode).toBe(0);
      expect(readTasks(path)[1].answer).toBeUndefined();
      expect(readTasks(path)[1].owes?.to).toBe(primary.id);
    });
  });
  for (const ball of ["done", "theirs"] as const) it("checks each due linked question once through a " + ball + " primary", () => {
    withTasks([{ ...primary, ball }, { ...member, rechecked_at: now }], path => {
      const targets = () => taskTargets(readTasks(path)).map(t => t.url);
      const dispatch = plan({}, taskTargets(readTasks(path)), Date.now(), () => false);
      expect(dispatch.start.map(j => j.url)).toEqual([primary.id]);
      expect(run(path, "check", primary.id, "--verify-only").exitCode).toBe(1);
      const seen = groupVersion(readTasks(path), primary.id);
      expect(run(path, "check", primary.id, "--seen", seen).exitCode).toBe(0);
      expect(run(path, "check", primary.id, "--verify-only").exitCode).toBe(0);
      expect(run(path, "check", primary.id, "--seen", seen).exitCode).toBe(1);
      dispatch.queue[primary.id]!.exit_code = 0;
      const next = plan(dispatch.queue, taskTargets(readTasks(path)), Date.now(), () => false);
      expect(next.start).toEqual([]);
      expect(next.queue[primary.id]).toBeUndefined();
      expect(targets()).toEqual([]);
      for (let count = 1; count <= 5; count++) {
        const rows = readTasks(path);
        expect(rows[1]).toMatchObject({ question: "q", rechecks: count, evaluated_activity: at });
        expect(closeBlocker(rows, primary.id)).toContain(member.id);
        rows[1]!.rechecked_at = now;
        writeTasks(path, rows);
        expect(targets()).toEqual([]);
        closeStale(path);
      }
      expect(readTasks(path)[1]!.ball).toBe("human");
      expect(closeBlocker(readTasks(path), primary.id)).toContain(member.id);
      expect(targets()).toEqual([]);
    });
  });
  it("retains questions and their reply or review obligations", () => {
    for (const debt of [{ owes: { to: primary.id, since: at } }, { review_pending: true }]) {
      withTasks([primary, { ...restartRecheck(member, now), rechecks: 5, ...debt }], path => {
        closeStale(path);
        const rows = readTasks(path);
        expect(rows[1]).toMatchObject({ ...debt, ball: "human", question: "q" });
        expect(closeBlocker(rows, primary.id)).toContain(member.id);
        expect(taskTargets(rows)).toEqual([]);
      });
    }
  });
  it("linking a conversation assigns the debt and revives the ticket before the next record", () => {
    withTasks([primary, { ...member, links: [], ball: "mine", question: undefined, options: undefined }], path => {
      expect(run(path, "link", member.id, primary.url).exitCode).toBe(0);
      const rows = readTasks(path);
      expect(rows[1].owes?.to).toBe(primary.id);
      expect(rows[0].ball).toBe("mine");
      expect(run(path, "record", member.id, "--seen", groupVersion(rows, member.id), "--ball", "theirs", "--follow-up", later).exitCode).toBe(0);
      const next = readTasks(path);
      expect(taskTargets(next).map(t => t.url)).toEqual([primary.id]);
      expect(closeBlocker(next, primary.id)).toContain(member.id);
      expect(merge(next, [{ ...primary, activity: later }], later).rows[0].ball).toBe("mine");
    });
  });
});

import { plan as queuePlan } from "./queue.ts";

it.each([true, false])("resumes the answered generation through a blocked worker once (new activity=%s)", changed => {
  const path = join(mkdtempSync(join(tmpdir(), "resume-")), "tasks"), id = I().id;
  const run = (...args: string[]) => {
    const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "tasks.ts"), ...args, "--ledger", path], { stdin: Buffer.from("") });
    expect(r.stderr.toString()).toBe("");
    expect(r.exitCode).toBe(0);
    return r.stdout.toString();
  };
  const start = () => queuePlan({}, taskTargets(readTasks(path)), Date.now(), () => false).start;
  const row = dispatchQuestion(merge([], [I()], now).rows[0]!, "Ship?", ["Yes"], new Date().toISOString());
  writeTasks(path, [row]);
  decideTask(path, id, "Hold");
  expect(start()).toEqual([]);
  const answered = decideTask(path, id, "Yes", false, "human", pendingTasks(readTasks(path))[0].question_id);
  const first = start()[0];
  expect(first).toMatchObject({ decision: { at: answered.answer!.at, by: "human" } });
  run("record", id, "--ball", "mine", "--blocked-on", "jira", "--seen", groupVersion(readTasks(path), id));
  expect(start()).toEqual([]);
  if (changed) writeTasks(path, merge(readTasks(path), [I({ activity: "2", ball: "done" })], now).rows);
  expect(run("upsert", "--recent-covered-until", "jira=" + new Date().toISOString())).toContain("released");
  const resumed = queuePlan({ [id]: { ...first, state: "running", exit_code: 0 } },
    taskTargets(readTasks(path)), Date.now(), () => false).start[0];
  if (!changed) expect(resumed.trigger).toBe(first.trigger);
  expect(resumed).toMatchObject({ decision: { at: answered.answer!.at, by: "human" } });
  const shown = JSON.parse(run("show", id));
  expect(shown).toMatchObject({ question_id: row.question_id, question: row.question, options: row.options, answer: answered.answer });
  run("record", id, "--ball", "done", "--note", "shipped", "--seen", shown.version);
  run("upsert", "--recent-covered-until", "jira=" + new Date().toISOString());
  expect(start()).toEqual([]);
  expect(readTasks(path)[0].answer).toBeUndefined();
});
