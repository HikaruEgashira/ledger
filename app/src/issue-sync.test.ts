import { describe, expect, it } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { taskSnapshot } from "./task-snapshot.ts";
import { closeIssueTasks, issuePath, readTasks, syncIssues, taskCard, unsourcedTasks, writeTasks, type TaskRow } from "./tasks.ts";

const now = "2026-12-23T00:00:00.000Z";
const T = (n: number, o: Partial<TaskRow> = {}): TaskRow => ({
  id: `browser:example-org/r#${n}`, source: "browser", axis: "respond", url: `https://github.com/example-org/r/issues/${n}`,
  title: "t", counterpart: "a", ball: "theirs", activity: "2026-12-04T00:00:00Z", intake_at: "2026-12-04T00:00:00.000Z", synced_at: "2026-12-04T00:00:00.000Z", ...o,
});
const path = (n: number) => `repos/example-org/r/issues/${n}`;
const temp = <X>(f: (dir: string) => X): X => {
  const dir = mkdtempSync(join(tmpdir(), "issue-sync-"));
  try { return f(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
};

describe("issue-sync", () => {
  it("recognizes GitHub Issue URLs only", () => {
    expect(issuePath("https://github.com/example-org/r/issues/1#issuecomment-2")).toBe(path(1));
    for (const u of ["https://github.com/example-org/r/pull/1", "https://github.com/example-org/r/issues", "https://evil.example/github.com/o/r/issues/1", "https://github.com/o/r/issues/1x"]) expect(issuePath(u)).toBeNull();
  });
  it("closes the task of a closed Issue and lowers the unfinished count", () => temp((dir) => {
    const ledger = join(dir, "tasks");
    writeTasks(ledger, [T(1), T(2), T(3), T(4, { url: "https://github.com/example-org/r/pull/4" })]);
    const unfinished = () => taskSnapshot(ledger).daily.at(-1)!;
    const before = unfinished();
    const asked: string[] = [];
    const code = syncIssues(ledger, (p) => (asked.push(p), p === path(1) ? "closed" : p === path(2) ? "open" : null));
    expect(asked).toEqual([path(1), path(2), path(3)]);
    expect(code).toBe(1); // an unreadable Issue is reported and stays open
    expect(readTasks(ledger).map((r) => r.ball)).toEqual(["done", "theirs", "theirs", "theirs"]);
    expect(unfinished()).not.toEqual(before);
  }));
  it("reads the state with gh and starts no agent", () => temp((dir) => {
    const ledger = join(dir, "tasks"), gh = join(dir, "gh");
    writeTasks(ledger, [T(1)]);
    writeFileSync(gh, `#!/bin/sh\n[ "$2" = "${path(1)}" ] && echo closed\n`);
    chmodSync(gh, 0o755);
    const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "tasks.ts"), "sync-issues", "--ledger", ledger], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
    expect(r.stdout.toString()).toBe("issue-closed\tbrowser:example-org/r#1\n");
    expect(r.exitCode).toBe(0);
    expect(readTasks(ledger)[0]!.ball).toBe("done");
  }));
  it("drops an unanswered question but keeps an unconsumed answer, a wait and an owed reply", () => {
    const answer = { choice: "x", at: now, by: "human" as const };
    const rows = [T(1, { ball: "human", question: "q" }), T(2, { ball: "human", question: "q", answer }), T(3, { wait_for: "apply" }), T(4, { owes: { to: "jira:P-1", since: now } })];
    const res = closeIssueTasks(rows, new Set([1, 2, 3, 4].map(path)), now);
    expect(res.done).toEqual([rows[0]!.id]);
    expect(res.rows[0]).toMatchObject({ ball: "done", question: undefined });
    expect(res.held.map((h) => h.id)).toEqual(rows.slice(1).map((r) => r.id));
  });
  it("closes a primary once its closed member no longer blocks it", () => {
    const rows = [T(1, { links: [T(2).url, "https://github.com/example-org/r/pull/9"] }), T(2, { ball: "mine", intake_at: now, links: ["https://github.com/example-org/r/pull/9"] })];
    expect(closeIssueTasks(rows, new Set([path(1)]), now).held).toHaveLength(1);
    expect(closeIssueTasks(rows, new Set([path(1), path(2)]), now).done).toEqual([rows[1]!.id, rows[0]!.id]);
  });
  it("reports open tasks whose source has no connector", () => {
    const rows = [T(1), T(2, { ball: "done" }), T(3, { id: "jira:P-1", source: "jira" }), T(4, { id: "host-resource:disk", source: "host-resource" })];
    expect(unsourcedTasks(rows).map((r) => r.id)).toEqual([rows[0]!.id]);
    expect(rows.map((r) => !!taskCard(r).last_error)).toEqual([true, false, false, false]);
  });
});
