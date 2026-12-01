import { expect, test } from "bun:test";
import type { Card } from "./dashboard.ts";
import { humanize, plan, reports } from "./timeline.ts";

const card = (o: Partial<Card>): Card => ({
  kind: "review",
  url: "https://github.com/o/r/pull/1",
  repository: "o/r",
  pr_number: 1,
  status: "queued",
  priority: null,
  title: null,
  author: null,
  action: null,
  last_error: null,
  updated_at: null,
  added_at: null,
  approved_at: null,
  changes_requested_at: null,
  merged_at: null,
  completed_at: null,
  ...o,
});

test("review plan marks steps before the status done and the status step current", () => {
  const p = plan(card({ status: "approved" }));
  expect(p.steps.map((s) => s.state)).toEqual(["done", "done", "current", "pending", "pending"]);
  expect(p.progress).toBe(40);
});

test("a status waiting on someone else shows its step as blocked", () => {
  expect(plan(card({ status: "changes_requested" })).steps[0].state).toBe("blocked");
});

test("completed and merged-authored plans are full", () => {
  expect(plan(card({ status: "completed" })).progress).toBe(100);
  expect(plan(card({ kind: "authored", status: "mine_ready_to_merge", merged_at: "2026-12-01T00:00:00Z" })).progress).toBe(100);
});

test("reports merge milestones with matching log lines, newest first", () => {
  const r = card({ added_at: "2026-12-01T00:00:00Z", approved_at: "2026-12-01T02:00:00Z" });
  const logs = [
    { source: "worker", level: "warn" as const, ts: "2026-12-01T01:00:00Z", links: [r.url], msg: "retry\nstack" },
    { source: "worker", level: "info" as const, ts: "2026-12-01T03:00:00Z", links: ["https://github.com/o/r/pull/2"], msg: "other" },
  ];
  expect(reports(r, logs).map((x) => x.text)).toEqual(["Approved", "retry", "Added to ledger"]);
});

test("humanize turns JSON events into readable text and drops the item URL", () => {
  const u = "https://github.com/o/r/pull/1";
  expect(humanize(`{"event":"QUEUE_FAILED","url":"${u}","exit_code":1,"at":"x"}`, u)).toBe("Worker failed · exit code 1");
  expect(humanize(`{"event":"QUEUE_DONE","url":"${u}","exit_code":0}`, u)).toBe("Worker finished");
  expect(humanize(`{"event":"HEAD_CHANGED","url":"${u}","head_sha":"fe983d4aaaaaaaaaaaaa"}`, u)).toBe("New commits pushed · head sha fe983d4");
  expect(humanize(`skip\t${u}\tstack not ready`, u)).toBe("skip stack not ready");
});
