import { expect, test } from "bun:test";
import { makeNote } from "./notes.ts";
import { humanize, reports } from "../webui/timeline.ts";
import { parseLines } from "./logs.ts";
import type { Card } from "../webui/dashboard.ts";
import type { SourceRule } from "../webui/sourcekey.ts";

const RULES: SourceRule[] = [
  { name: "github", hosts: ["github.com"], id: "{scope}#{key}", urls: [{ match: "github\\.com/(?<scope>[^/]+/[^/]+)/pull/(?<key>\\d+)" }] },
  { name: "slack", hosts: ["slack.com"], urls: [{ match: "/archives/(?<scope>[A-Z0-9]+)/p(?<s>\\d{10})(?<us>\\d{6})", key: "{s}.{us}" }] },
];
const THREAD = "https://example.slack.com/archives/C0EXAMPLE/p1700000000000100";

test("makeNote derives the source and normalizes the time", () => {
  expect(makeNote(THREAD, "2024-01-01T09:00:00+09:00", " 相手:\n回答待ち ", RULES)).toEqual({
    event: "ITEM_NOTE", url: THREAD, at: "2024-01-01T00:00:00.000Z", source: "slack", summary: "相手: 回答待ち",
  });
});

test("makeNote rejects unknown URLs, bad times, long lines and credentials", () => {
  expect(() => makeNote("https://unknown.example.com/x", "2024-01-01T00:00:00Z", "x", RULES)).toThrow("not an item URL");
  expect(() => makeNote(THREAD, "yesterday", "x", RULES)).toThrow("ISO 8601");
  expect(() => makeNote(THREAD, "2024-01-01T00:00:00Z", "あ".repeat(161), RULES)).toThrow("at most 160");
  expect(() => makeNote(THREAD, "2024-01-01T00:00:00Z", "token ghp_exampleexample", RULES)).toThrow("credential");
});

test("notes land on the timeline of the card and its linked items, at the event time", () => {
  const pr = "https://github.com/acme/widgets/pull/7";
  const lines = [
    JSON.stringify(makeNote(THREAD, "2024-01-02T00:00:00Z", "相手: 失敗したと報告", RULES)),
    JSON.stringify(makeNote(pr, "2024-01-03T00:00:00Z", "レビュアー: 承認", RULES)),
  ];
  const logs = parseLines("notes", lines);
  expect(logs[0]!.level).toBe("info");
  const card = { url: THREAD, links: [pr], title: "t", status: "queued" } as Card;
  expect(reports(card, logs).map((r) => [r.ts, r.text])).toEqual([
    ["2024-01-03T00:00:00.000Z", "github · レビュアー: 承認"],
    ["2024-01-02T00:00:00.000Z", "slack · 相手: 失敗したと報告"],
  ]);
  expect(humanize(lines[1]!, pr)).toBe("github · レビュアー: 承認");
});
