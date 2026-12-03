import { describe, expect, it } from "bun:test";
import { dispatch, githubTarget, parseReply, plan, render, type Open } from "./decide-gh.ts";

const O = (over: Partial<Open> = {}): Open => ({ key: "task:a", kind: "task", ref: "a", url: "https://github.com/o/r/pull/3", title: "t", question: "q", options: ["A（推奨）", "B"], ...over });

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
    expect(body).toContain("**期限**: 2026-12-04 09:00 JST");
    expect(render(O({ question: "GitHub Mobile で承認してください（番号 42）" }), 0).body).toContain("約 1 分");
  });
  it("upserts new and changed questions, keeps unchanged ones and closes gone ones", () => {
    const first = plan([O()], {}, 0);
    expect(first.upsert.map((u) => u.key)).toEqual(["task:a"]);
    const st = { "task:a": { at: new Date(0).toISOString(), hash: first.upsert[0]!.hash }, "task:gone": { at: "x", hash: "h" } };
    const same = plan([O()], st, 0);
    expect(same.upsert).toEqual([]);
    expect(same.close).toEqual(["task:gone"]);
    // A new GitHub Mobile number changes the question: the same key is edited, not a new notice.
    expect(plan([O({ question: "番号 43" })], st, 0).upsert.map((u) => u.key)).toEqual(["task:a"]);
  });
  it("dispatches the bot workflow", () => {
    const calls: string[][] = [];
    dispatch((c) => (calls.push(c), { code: 0, stdout: "", stderr: "", timedOut: false }), "o/r", "u", "upsert", "k", "T", "B");
    expect(calls[0]).toEqual(["gh", "workflow", "run", "human-turn.yml", "-R", "o/r", "-f", "op=upsert", "-f", "key=k", "-f", "title=T", "-f", "body=B", "-f", "assignee=u"]);
  });
});
