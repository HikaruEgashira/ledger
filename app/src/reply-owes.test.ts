import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeBlocker, groupVersion, idFromUrl, readTasks, writeTasks, type TaskRow } from "./tasks.ts";

const at = "2026-12-04T00:00:00.000Z";
const base = { title: "t", counterpart: "a", activity: at, intake_at: at, synced_at: at };
const thread = "https://example.slack.com/archives/C1/p1000000001000000";
const id = idFromUrl(thread)!;
const ticket = { ...base, id: "jira:PROJ-1", source: "jira", axis: "respond", url: "https://example.atlassian.net/browse/PROJ-1", ball: "theirs", links: [thread] } as TaskRow;
const member = (ball: TaskRow["ball"], owes?: TaskRow["owes"]) => ({ ...base, id, source: "slack", axis: "review", url: thread, ball, owes }) as TaskRow;

const owes = { to: ticket.id, since: at };
// Without `owes`: the ticket closed before the member was settled, so `record` asks for a reply and `reply` must accept it.
test.each([["theirs", owes], ["triage", owes], ["mine", owes], ["theirs", undefined]] as const)("a recorded reply discharges a member that was %s (owes %p)", (ball, owes) => {
  const dir = mkdtempSync(join(tmpdir(), "reply-owes-")), ledger = join(dir, "tasks");
  try {
    writeTasks(ledger, [ticket, member(ball, owes)]);
    const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "tasks.ts"), "reply", id, "--ledger", ledger, "--seen", groupVersion(readTasks(ledger), id), "--url", thread, "--note", "answered in the thread"], { stdout: "pipe", stderr: "pipe" });
    expect(r.stderr.toString()).not.toContain("error:");
    expect(r.exitCode).toBe(0);
    const rows = readTasks(ledger), m = rows.find((x) => x.id === id)!;
    expect(m).toMatchObject({ ball: "done", replied: { url: thread } });
    expect(m.owes).toBeUndefined();
    expect(rows.find((x) => x.id === ticket.id)!.ball).toBe("theirs");
    expect(closeBlocker(rows, ticket.id)).toBeNull();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
