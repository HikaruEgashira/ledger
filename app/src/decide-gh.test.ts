import { describe, expect, it } from "bun:test";
import { dispatch, githubTarget, parseReply, plan, render, type Open } from "./decide-gh.ts";

const O = (over: Partial<Open> = {}): Open => ({ key: "task:a#gen", question_id: "gen", kind: "task", ref: "a", url: "https://github.com/o/r/pull/3", title: "t", question: "q", options: ["A（推奨）", "B"], ...over });

describe("decide-gh", () => {
  it("parses numbered, exact and free-text replies", () => {
    expect(parseReply("2", ["A", "B"])).toEqual({ choice: "B", custom: false });
    expect(parseReply("A", ["A（推奨）", "B"])).toEqual({ choice: "A（推奨）", custom: false });
    expect(parseReply(" 先に確認して ", ["A", "B"])).toEqual({ choice: "先に確認して", custom: true });
  });
  it("finds the GitHub target", () => {
    expect(githubTarget("https://github.com/o/r/issues/12#x")).toEqual({ repo: "o/r", number: 12 });
    expect(githubTarget("https://x.atlassian.net/browse/A-1")).toBeNull();
  });
  it("renders what to decide, the recommendation and the deadline", () => {
    const { body } = render(O(), Date.parse("2026-12-03T00:00:00Z"));
    expect(body).toContain("**決めること**: q");
    expect(body).toContain("**推奨**: A");
    expect(body.split("\n")).toContain("**期限**: 2026-12-04 09:00 JST");
  });
  it("upserts new and changed questions, keeps unchanged ones and closes gone ones", () => {
    const first = plan([O()], {}, 0);
    expect(first.upsert.map((u) => u.key)).toEqual(["task:a#gen"]);
    const st = { "task:a#gen": { at: new Date(0).toISOString(), hash: first.upsert[0]!.hash }, "task:gone": { at: "x", hash: "h" } };
    const same = plan([O()], st, 48 * 3_600_000);
    expect(same.upsert).toEqual([]);
    expect(same.close).toEqual(["task:gone"]);
    // Display changes within a generation edit its notice.
    expect(plan([O({ question: "q2" })], st, 0).upsert.map((u) => u.key)).toEqual(["task:a#gen"]);
  });
  it("dispatches the bot workflow", () => {
    const calls: string[][] = [];
    dispatch((c) => (calls.push(c), { code: 0, stdout: "", stderr: "", timedOut: false }), "o/r", "u", "upsert", "k", "T", "B");
    expect(calls[0]).toEqual(["gh", "workflow", "run", "human-turn.yml", "-R", "o/r", "-f", "op=upsert", "-f", "key=k", "-f", "title=T", "-f", "body=B", "-f", "assignee=u"]);
  });
});

import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { noticeKey, record } from "./decide-gh.ts";
import { pendingTasks, writeTasks, readTasks, type TaskRow } from "./tasks.ts";

it("ignores an old task notice and validates the generation again when saving", () => {
  const path = join(mkdtempSync(join(tmpdir(), "notice-task-")), "tasks");
  const ask = (question: string) => {
    writeTasks(path, [{ id: "a", source: "slack", counterpart: "peer", activity: new Date().toISOString(), url: "u", ball: "human", question, options: ["A", "B"] } as TaskRow]);
    const id = pendingTasks(readTasks(path))[0]!.question_id;
    return O({ key: noticeKey("task", "a", id), question_id: id, question });
  };
  const old = ask("first"), current = ask("second");
  const p = plan([current], { [old.key]: { at: "t", hash: "h", issue: 10 }, "task:a": { at: "t", hash: "h" } });
  expect(p.close).toEqual([old.key, "task:a"]);
  expect(p.upsert[0]?.key).toBe(current.key);
  expect(() => record(old, "A", false, undefined, path)).toThrow("stale");
  record(current, "A", false, undefined, path);
  expect(readTasks(path)[0]?.answer?.choice).toBe("A");
});
