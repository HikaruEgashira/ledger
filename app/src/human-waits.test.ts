import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { waits, type Answer } from "./human-waits.ts";
import * as store from "./lib/store.ts";
import { decideTask, dispatchQuestion, historyPath, pendingTasks, readTasks, restartRecheck, type TaskRow } from "./tasks.ts";

const asked_at = "2026-12-01T00:00:00Z"; // a Tuesday; its week starts on 2026-11-30
const after = (h: number) => new Date(Date.parse(asked_at) + h * 3_600_000).toISOString();

test("reports each week's median and longest wait, and the age of open questions", () => {
  const answers: Answer[] = [
    { id: "a", asked_at, at: after(1), by: "human" },
    { id: "b", asked_at, at: after(3), by: "human" },
    { url: "p", asked_at, at: after(10) },
    { url: "q", asked_at, at: after(20), by: "human" },
    { id: "a", asked_at: after(150), at: after(152), by: "human" }, // asked again: a separate wait, next week
  ];
  expect(waits(answers, [{ ref: "new", asked_at: after(9) }, { ref: "old", asked_at }, { ref: "legacy" }], Date.parse(after(12)))).toEqual({
    weeks: { "2026-11-30": { answered: 4, median_wait_h: 6.5, max_wait_h: 20 }, "2026-12-07": { answered: 1, median_wait_h: 2, max_wait_h: 2 } },
    open: [{ ref: "old", asked_at, wait_h: 12 }, { ref: "new", asked_at: after(9), wait_h: 3 }],
  });
});

test("the first answer ends the wait; auto answers and unknown ask times are left out", () => {
  expect(waits([
    { id: "a", asked_at, at: after(2), by: "human" }, // Hold
    { id: "a", asked_at, at: after(90), by: "human" }, // the later choice on the held question
    { id: "b", asked_at, at: after(5), by: "auto" },
    { id: "c", at: after(5), by: "human" },
    { id: "d", asked_at: "invalid", at: after(5), by: "human" },
  ], []).weeks).toEqual({ "2026-11-30": { answered: 1, median_wait_h: 2, max_wait_h: 2 } });
});

test("a task keeps its ask time through rechecks and records it with the answer", () => {
  const path = join(mkdtempSync(join(tmpdir(), "waits-")), "tasks");
  const at = new Date(Date.now() - 3_600_000).toISOString(), now = new Date().toISOString();
  const row = { id: "s:1", source: "slack", ball: "mine", axis: "review", title: "t", counterpart: "x", url: "https://example.org/1", activity: at, intake_at: at, synced_at: at } satisfies TaskRow;
  store.setRows(path, [restartRecheck(dispatchQuestion(row, "A or B?", ["A", "B"], at), now)]);
  expect(pendingTasks(readTasks(path))).toMatchObject([{ id: "s:1", asked_at: at }]);
  decideTask(path, "s:1", "A");
  expect(store.rows<Answer>(historyPath(path))).toMatchObject([{ id: "s:1", asked_at: at, choice: "A", by: "human" }]);
  expect(Object.values(waits(store.rows<Answer>(historyPath(path)), []).weeks)).toEqual([{ answered: 1, median_wait_h: 1, max_wait_h: 1 }]);
});
