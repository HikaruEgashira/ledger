import {expect, test} from "bun:test";
import {DAY, HOUR, taskBuckets, taskTransitions} from "@hikae/ledger-core/taskMetrics";
test("a reopened Task retains its original first-close duration", () => {
  const task = taskTransitions("task", 0, [
    {id:"closed",at:50*DAY,state:"CLOSED"},
    {id:"again",at:50*DAY+HOUR,state:"OPEN"},
    {id:"final",at:51*DAY,state:"CLOSED"},
  ]);
  const days = taskBuckets([task],50*DAY,52*DAY,DAY);
  expect(days[0]).toMatchObject({reopened:1,closed:1,firstHours:{p90:50*24}});
  expect(days[1]).toMatchObject({reopened:0,closed:1,firstHours:{p90:null}});
});

test("task lifecycle log records creation and done transitions, and events of a Task absent from the ledger need its creation", async () => {
  const {lifecycleEvents} = await import("./tasks.ts");
  const {tasksFromEvents} = await import("./task-snapshot.ts");
  const row = (id: string, ball: string) => ({id, ball, intake_at: "2026-12-01T00:00:00.000Z"}) as any;
  expect(lifecycleEvents([], [row("a", "mine")], "2026-12-02T00:00:00.000Z")).toEqual([{id: "a", at: "2026-12-01T00:00:00.000Z", kind: "created"}]);
  expect(lifecycleEvents([row("a", "mine")], [row("a", "done")], "2026-12-02T00:00:00.000Z")).toEqual([{id: "a", at: "2026-12-02T00:00:00.000Z", kind: "closed"}]);
  expect(lifecycleEvents([row("a", "done")], [row("a", "triage")], "2026-12-03T00:00:00.000Z")).toEqual([{id: "a", at: "2026-12-03T00:00:00.000Z", kind: "reopened"}]);
  expect(lifecycleEvents([row("a", "mine")], [row("a", "theirs")], "2026-12-03T00:00:00.000Z")).toEqual([]);
  const tasks = tasksFromEvents([
    {id: "a", at: "2026-12-01T00:00:00.000Z", kind: "created"},
    {id: "a", at: "2026-12-02T00:00:00.000Z", kind: "closed"},
    {id: "legacy", at: "2026-12-02T00:00:00.000Z", kind: "closed"},
  ]);
  expect(tasks.map(task => task.id)).toEqual(["a"]);
  expect(tasks[0]!.changes.map((change: {kind: string}) => change.kind)).toEqual(["created", "closed"]);
});

test("Tasks older than the lifecycle log count from intake unless their close time is unknown", async () => {
  const {tasksFromEvents} = await import("./task-snapshot.ts");
  const row = (id: string, ball: "mine" | "done") => ({id, ball, intake_at: "2026-12-01T00:00:00.000Z"});
  const tasks = tasksFromEvents([
    {id: "closed-later", at: "2026-12-03T00:00:00.000Z", kind: "closed"},
    {id: "closed-before-log", at: "2026-12-03T00:00:00.000Z", kind: "reopened"},
  ], [row("open", "mine"), row("closed-later", "done"), row("closed-before-log", "mine"), row("done", "done")]);
  expect(tasks.map(task => task.id)).toEqual(["open", "closed-later"]);
  const at = Date.parse("2026-12-01T00:00:00.000Z");
  const [first, , third] = taskBuckets(tasks, at, at + 3 * DAY, DAY);
  expect(first).toMatchObject({created: 2, closed: 0, open: 2});
  expect(third).toMatchObject({created: 0, closed: 1, open: 1, firstHours: {median: 48}});
});

test("host monitor alerts are not Tasks in the metrics", async () => {
  const {tasksFromEvents} = await import("./task-snapshot.ts");
  expect(tasksFromEvents([
    {id: "host-resource:audit", at: "2026-12-01T00:00:00.000Z", kind: "created"},
    {id: "host-resource:audit", at: "2026-12-01T00:01:00.000Z", kind: "closed"},
  ], [{id: "host-resource:disk", ball: "theirs", intake_at: "2026-12-01T00:00:00.000Z"}])).toEqual([]);
});
