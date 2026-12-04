import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { schema } from "./lib/store.ts";
import { readThread, threadMessages, upsertThread } from "./threads.ts";

const url = "https://example.slack.com/archives/C0123ABC/p1764800000000100";
const msg = { author: "U1", at: "2026-12-04T00:00:00Z", text: "見てください" };

describe("threads", () => {
  it("upserts a thread with source and scope from its task id", () => {
    const db = schema(new Database(":memory:"));
    upsertThread(db, { url, id: "slack:C0123ABC:1764800000.000100", messages: [msg], activity: msg.at }, "2026-12-04T01:00:00Z");
    upsertThread(db, { url, id: "slack:C0123ABC:1764800000.000100", messages: [msg, { ...msg, text: "返信" }], activity: "2026-12-04T00:02:00Z" }, "2026-12-04T02:00:00Z");
    const t = readThread(db, url)!;
    expect([t.source, t.scope]).toEqual(["slack", "C0123ABC"]);
    expect(t.messages.map((m) => m.text)).toEqual(["見てください", "返信"]);
    expect([t.activity, t.fetched_at]).toEqual(["2026-12-04T00:02:00Z", "2026-12-04T02:00:00Z"]);
  });
  it("serves any source", () => {
    const db = schema(new Database(":memory:"));
    upsertThread(db, { url: "https://example.atlassian.net/browse/SEC-1", id: "jira:SEC-1", messages: [msg], activity: msg.at }, msg.at);
    expect(readThread(db, "https://example.atlassian.net/browse/SEC-1")!.scope).toBe("SEC-1");
  });
  it("returns null for a thread never synced", () => {
    expect(readThread(schema(new Database(":memory:")), url)).toBeNull();
  });
  it("rejects malformed messages instead of filling them in", () => {
    expect(threadMessages([{ author: "U1", at: "x" }])).toBeNull();
    expect(threadMessages([])).toBeNull();
    expect(threadMessages(undefined)).toBeNull();
    expect(threadMessages([msg])).toEqual([msg]);
  });
});
