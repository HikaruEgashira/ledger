import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { chatSchema, fetchThread, parseThread, readThread, sendReply, threadsFor, toolEvents } from "./chat.ts";
import type { TaskRow } from "./tasks.ts";

const THREAD = `=== THREAD PARENT MESSAGE ===
From: Alice <a@example.com> (U001)
Time: 2026-01-01 10:00:00 JST
Message TS: 1700000000.000100
> hello
>
>   *keep* <https://example.com|link>
> Reactions: eyes (1)

=== THREAD REPLIES (1 total) ===

--- Reply 1 of 1 ---
From: Bob (U002)
Time: 2026-01-01 10:01:00 JST
Message TS: 1700000060.000200
> > quoted
`;

const row = (o: Partial<TaskRow>): TaskRow => ({ source: "slack", axis: "review", ball: "mine", url: "", title: "t", activity: "", id: "", intake_at: "2026-01-01T00:00:00Z", synced_at: "", ...o }) as TaskRow;
const stream = (events: { name: string; input: object; result: string; error?: boolean }[]) =>
  events
    .flatMap((e, i) => [
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "ignored" }, { type: "tool_use", id: `t${i}`, name: e.name, input: e.input }] } }),
      JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: `t${i}`, content: [{ type: "text", text: e.result }], is_error: e.error ?? false }] } }),
    ])
    .join("\n");

describe("parseThread", () => {
  test("keeps bodies verbatim and drops metadata lines", () => {
    const m = parseThread(THREAD);
    expect(m.map((x) => [x.ts, x.user, x.name])).toEqual([
      ["1700000000.000100", "U001", "Alice"],
      ["1700000060.000200", "U002", "Bob"],
    ]);
    expect(m[0]!.text).toBe("hello\n\n  *keep* <https://example.com|link>");
    expect(m[1]!.text).toBe("> quoted");
  });
});

describe("threadsFor", () => {
  const rows = [
    row({ id: "slack:C1:1.000001", url: "https://x.slack.com/archives/C1/p1000001", links: ["https://github.com/o/r/pull/3"] }),
    row({ id: "jira:OPS-1", url: "https://x.atlassian.net/browse/OPS-1", source: "jira" }),
    row({ id: "slack:C2:2.000002", url: "https://x.slack.com/archives/C2/p2000002" }),
  ];
  test("a PR card finds the threads linking it", () => expect(threadsFor("https://github.com/o/r/pull/3", rows).map((r) => r.id)).toEqual(["slack:C1:1.000001"]));
  test("a thread card finds itself", () => expect(threadsFor(rows[2]!.url, rows).map((r) => r.id)).toEqual(["slack:C2:2.000002"]));
  test("non-slack cards without links find nothing", () => expect(threadsFor(rows[1]!.url, rows)).toEqual([]));
});

describe("worker runs", () => {
  const db = () => chatSchema(new Database(":memory:"));
  const r = { id: "slack:C1:1700000000.000100", url: "u", title: "t" };
  test("toolEvents pairs uses with results and ignores model text", () => {
    expect(toolEvents(stream([{ name: "mcp__s__slack_read_thread", input: { a: 1 }, result: "x" }]))).toEqual([{ tool: "mcp__s__slack_read_thread", input: { a: 1 }, result: "x", error: false }]);
  });
  test("fetchThread stores the tool result, not the model's words", async () => {
    const d = db();
    const n = await fetchThread(d, r.id, async () => toolEvents(stream([{ name: "mcp__s__slack_read_thread", input: {}, result: JSON.stringify({ messages: THREAD }) }])));
    expect(n).toBe(2);
    expect(readThread(d, r).messages.map((m) => m.text)).toEqual(["hello\n\n  *keep* <https://example.com|link>", "> quoted"]);
  });
  test("fetchThread fails without a successful read", async () => {
    await expect(fetchThread(db(), r.id, async () => [])).rejects.toThrow();
  });
  test("sendReply accepts only the exact text in the same thread", async () => {
    const ok = { name: "mcp__s__slack_send_message", input: { channel_id: "C1", thread_ts: "1700000000.000100", message: "hi" }, result: "ok" };
    await sendReply(db(), r.id, " hi ", async () => toolEvents(stream([ok])));
    await expect(sendReply(db(), r.id, "hi", async () => toolEvents(stream([{ ...ok, input: { ...ok.input, message: "hi!" } }])))).rejects.toThrow("differs");
    await expect(sendReply(db(), r.id, "hi", async () => toolEvents(stream([{ ...ok, error: true }])))).rejects.toThrow("send failed");
    await expect(sendReply(db(), r.id, "  ", async () => [])).rejects.toThrow("empty");
  });
});
