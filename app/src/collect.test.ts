import { expect, it } from "bun:test";
import { codexBinary, resolveServer } from "./lib/mcp.ts";
import type { CollectIo, CollectPlan } from "./lib/collector.ts";
import { judgeItems, parseVerdicts } from "./task-collect.ts";
import { sealed } from "./tasks.ts";
import { collect as slack, parseHits, parseThread } from "../../skills/sources/slack/collect.ts";
import { collect as jira, isoOf, parseIssues } from "../../skills/sources/jira/collect.ts";

const hit = (n: number, of: number, ch: string, ts: string, text: string, o: { root?: string; participants?: string } = {}) => `### Result ${n} of ${of}
Channel: #c (ID: ${ch})
${o.participants ? `Participants: ${o.participants}\n` : ""}From: Someone <mail> (ID: U9)${" "}
Time: 2026-01-02 09:00:00 JST
Message_ts: ${ts}
Permalink: [link](https://example.slack.com/archives/${ch}/p${ts.replace(".", "")}${o.root ? `?thread_ts=${o.root}&cid=${ch}` : ""})
Text:${" "}
> ${text}

---

`;
const page = (hits: string[], cursor?: string) => JSON.stringify({ results: `# Search Results for: \n\n${hits.length ? `## Messages (${hits.length} results)\n` : ""}${hits.join("")}`, pagination_info: cursor ? `For the next page of results use cursor \`${cursor}\`\n` : "" });
const thread = (...m: [string, string, string, string][]) => JSON.stringify({
  messages: `Channel: #c (C1)\n\n${m.map(([name, id, ts, text], i) => `${i ? `--- Reply ${i} of ${m.length - 1} ---` : "=== THREAD PARENT MESSAGE ==="}\nFrom: ${name} <mail> (${id})\nTime: 2026-01-02 09:00:00 JST\nMessage TS: ${ts}\n> ${text}\n> second line\n${i ? "" : "> Thread: 1 replies (latest: 2026-01-02 09:00:00 JST)\n"}`).join("\n")}`,
  pagination_info: "There are no more messages in this thread.\n",
});
const T = Date.parse("2026-01-02T00:00:00Z") / 1000;
const ts = (s: number) => `${T + s}.000100`;
const plan = (o: Partial<CollectPlan> = {}): CollectPlan => ({ recent_from: "2026-01-02T00:00:00Z", backfill_from: "2026-01-02T00:00:00Z", keywords: [], alert_channels: [], people: [], watch: [], ...o });
const io = (call: CollectIo["call"], o: Partial<CollectIo> = {}): CollectIo => ({ call, me: ["U1"], myName: "Me", excluded: () => false, seen: () => false, known: () => undefined, ...o });

it("reads a search result and refuses one it cannot read whole", () => {
  const r = parseHits(page([hit(1, 1, "C1", ts(1), "hello", { root: ts(0) })], "abc"));
  expect(r.hits[0]).toMatchObject({ channel: "C1", ts: ts(1), root: ts(0), from: "U9", text: "hello" });
  expect(r.cursor).toBe("abc");
  expect(parseHits(page([]))).toEqual({ hits: [], cursor: undefined });
  expect(() => parseHits(page([hit(1, 2, "C1", ts(1), "x")]).replace("(1 results)", "(2 results)"))).toThrow("read 1");
});

it("reads a thread's messages as written, without Slack's own footer", () => {
  expect(parseThread(thread(["A", "U9", ts(0), "please"], ["Me", "U1", ts(5), "ok"])).messages.map((m) => [m.author, m.id, m.text])).toEqual([["A", "U9", "please\nsecond line"], ["Me", "U1", "ok\nsecond line"]]);
});

it("follows every page, reads each new thread once and leaves out excluded and stored messages", async () => {
  const reads: string[] = [], filters: string[] = [];
  const call = async (tool: string, a: Record<string, any>) => {
    if (tool === "slack_read_thread") { reads.push(a.message_ts); return thread(["A", "U9", a.message_ts, "see https://github.com/acme/app/pull/7"]); }
    filters.push(`${a.keywords.join()} ${a.filters}`);
    if (a.filters === "with:me") return page([hit(1, 1, "D1", ts(1), "dm")]);
    if (a.keywords[0] === "<@U1>") return a.cursor ? page([hit(1, 2, "C1", ts(3), "two", { root: ts(2) }), hit(2, 2, "C1", ts(9), "old")]) : page([hit(1, 1, "C1", ts(2), "one")], "p2");
    return page([]);
  };
  const r = await slack(plan({ people: [{ name: "P", id: "U2" }] }), io(call, { excluded: (id) => id.startsWith("slack:D"), seen: (k) => k.endsWith(ts(9)) }));
  expect(reads).toEqual([ts(2)]);
  expect(filters.sort()).toEqual([" from:<@U1>", " with:me", "<@U1> -from:<@U1>", "<@U1> -from:<@U1>", "<@U2> -from:<@U2>"]);
  expect(r.items).toHaveLength(1);
  expect(r.items[0]).toMatchObject({ axis: "review", url: `https://example.slack.com/archives/C1/p${ts(2).replace(".", "")}`, prs: ["https://github.com/acme/app/pull/7"], seen: [`slack:C1:${ts(2)}`, `slack:C1:${ts(3)}`] });
});

it("brings back an open thread of mine only when someone else has written since", async () => {
  const url = `https://example.slack.com/archives/C1/p${ts(0).replace(".", "")}`;
  const run = (activity: string) => slack(plan({ watch: [url] }), io(async (tool) => tool === "slack_read_thread" ? thread(["Me", "U1", ts(0), "ask"], ["A", "U9", ts(60), "answer"], ["Me", "U1", ts(90), "thanks"]) : page([]), { known: () => ({ axis: "respond", activity }) }));
  expect((await run("2026-01-02T00:00:30Z")).items[0]).toMatchObject({ axis: "respond", counterpart: "A", thread: [{ author: "Me" }, { author: "A" }, { author: "Me" }] });
  expect((await run("2026-01-02T00:02:00Z")).items).toEqual([]);
});

it("takes new and moved issues, and finds finished ones even when Jira rejects a key", async () => {
  const issue = (key: string, updated: string) => ({ key, fields: { summary: key, updated, status: { name: "To Do" } } });
  const call = async (tool: string, a: Record<string, any>) => {
    if (tool === "getAccessibleAtlassianResources") return JSON.stringify({ data: { resources: [{ cloudId: "c", url: "https://example.atlassian.net" }] } });
    if (a.jql.startsWith("assignee")) return JSON.stringify({ data: a.nextPageToken ? { isLast: true, issues: [issue("A-2", "2026-01-02T09:00+0900")] } : { nextPageToken: "n", isLast: false, issues: [issue("A-1", "2026-01-01T09:00+0900")] } });
    if (a.jql.startsWith("reporter")) return JSON.stringify({ data: { isLast: true, issues: [issue("A-2", "2026-01-02T09:00+0900"), issue("A-3", "2026-01-02T09:00+0900")] } });
    if (a.jql.includes("GONE-1")) throw new Error("An issue with key 'GONE-1' does not exist");
    return JSON.stringify({ data: { isLast: true, issues: a.jql.includes("A-9") ? [{ key: "A-9" }] : [] } });
  };
  const r = await jira(plan({ open: ["A-8", "A-9", "GONE-1"] }), io(call, { known: (u) => (u.endsWith("A-1") ? { axis: "review", activity: "2026-01-01T00:00:00.000Z" } : undefined) }));
  expect(r.items.map((i) => [i.url.split("/").at(-1), i.axis, i.activity])).toEqual([["A-2", "review", "2026-01-02T00:00:00.000Z"], ["A-3", "respond", "2026-01-02T00:00:00.000Z"]]);
  expect(r.ended).toEqual(["A-9"]);
  expect(isoOf("2026-01-02T09:00:00.000Z")).toBe("2026-01-02T09:00:00.000Z");
  expect(() => parseIssues('{"data":{"isLast":false,"issues":[]}}')).toThrow("no next page");
});

it("drops only what the model answered to drop, and keeps an item it did not answer", async () => {
  const item = (title: string, judge?: string) => ({ axis: "review" as const, url: "u", title, counterpart: "", activity: "", ball: "triage" as const, judge });
  const say = (text: string) => async () => JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } });
  const out = await judgeItems([item("a", "x"), item("b", "x"), item("c", "x"), { ...item("e", "x"), must: true }, item("d")], "", say('{"i":0,"keep":false,"why":"w"}\n{"i":3,"keep":false,"why":"w"}\n{"i":1,"keep":true,"title":"B","summary":"s"}\nnot json'));
  expect(out.map((i) => i.title)).toEqual(["B", "c", "e", "d"]);
  expect(parseVerdicts('{"i":5,"keep":false}', 1)).toEqual([undefined]);
});

it("finds the one MCP server a connector means, and runs the judgment without config or write access", () => {
  expect(resolveServer(["x-slack", "jira"], "slack")).toBe("x-slack");
  expect(() => resolveServer(["a-slack", "b-slack"], "slack")).toThrow("several");
  expect(() => resolveServer([], "slack")).toThrow("no MCP server");
  const argv = ["/usr/bin/env", "/opt/bin/codex", "exec", "--json", "<prompt>"];
  expect(codexBinary(argv)).toBe("/opt/bin/codex");
  expect(codexBinary(["claude", "-p"])).toBeNull();
  expect(sealed(argv).slice(3, 7)).toEqual(["--ignore-user-config", "--ephemeral", "--sandbox", "read-only"]);
});
