import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSources } from "./lib/sources.ts";
import { openRecords, readTasks, syncPrompt, writeTasks, type TaskRow } from "./tasks.ts";

const T = (n: number, o: Partial<TaskRow> = {}): TaskRow => ({
  id: `jira:PROJ-${n}`, source: "jira", axis: "respond", url: `https://example.atlassian.net/browse/PROJ-${n}`,
  title: "t", counterpart: "a", ball: "theirs", activity: "2026-12-04T00:00:00Z", intake_at: "2026-12-04T00:00:00.000Z", synced_at: "2026-12-04T00:00:00.000Z", ...o,
});
const temp = (f: (ledger: string) => void) => {
  const dir = mkdtempSync(join(tmpdir(), "record-ended-"));
  try { f(join(dir, "tasks")); } finally { rmSync(dir, { recursive: true, force: true }); }
};
const upsert = (ledger: string, ...args: string[]) =>
  Bun.spawnSync([process.execPath, join(import.meta.dir, "tasks.ts"), "upsert", "--ledger", ledger, ...args], { stdin: new Uint8Array(), stdout: "pipe", stderr: "pipe" });

test("the main sync asks for every open ticket, beyond the watch limit", () => temp((ledger) => {
  const rows = Array.from({ length: 40 }, (_, i) => T(i + 1, i === 0 ? { for: "p" } : i === 1 ? { ball: "done" } : {}));
  expect(openRecords(rows, "jira")).toHaveLength(39);
  writeTasks(ledger, rows);
  const plan = (phase: "main" | "mention") => {
    const p = syncPrompt(ledger, loadSources().filter((s) => ["jira", "slack"].includes(s.name)), Date.now(), phase)!;
    return Object.fromEntries(JSON.parse(p.slice(p.indexOf("["))).map((x: any) => [x.source, x]));
  };
  expect(plan("main").jira.open).toContain("PROJ-1");
  expect(plan("main").jira.open).not.toContain("PROJ-2");
  expect(plan("main").slack.open).toBeUndefined();
  expect(plan("mention").jira.open).toBeUndefined();
}));

test("--ended closes finished tickets and holds those with work left", () => temp((ledger) => {
  const answer = { choice: "x", at: "2026-12-23T00:00:00.000Z", by: "human" as const };
  writeTasks(ledger, [T(1), T(2, { ball: "human", question: "q" }), T(3, { ball: "human", question: "q", answer }), T(4, { wait_for: "apply" }), T(5)]);
  const r = upsert(ledger, "--ended", 'jira=["PROJ-1","PROJ-2","PROJ-3","PROJ-4","PROJ-99"]');
  expect(r.exitCode).toBe(0);
  expect(r.stdout.toString()).toBe("ended\tjira:PROJ-1\nended\tjira:PROJ-2\n");
  expect(r.stderr.toString()).toContain("ended-held\tjira:PROJ-3");
  expect(r.stderr.toString()).toContain("ended-held\tjira:PROJ-4");
  expect(readTasks(ledger).map((x) => x.ball)).toEqual(["done", "done", "human", "theirs", "theirs"]);
}));

test("--ended rejects a source that is not a system of record and malformed keys", () => temp((ledger) => {
  writeTasks(ledger, [T(1)]);
  for (const x of ['slack=["C1:1.1"]', 'jira={"a":1}', "jira=[1]"]) expect(upsert(ledger, "--ended", x).exitCode).not.toBe(0);
  expect(readTasks(ledger)[0]!.ball).toBe("theirs");
}));
