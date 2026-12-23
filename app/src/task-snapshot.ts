import {DAY, HOUR, dayStart, taskBuckets, taskTransitions, type Task} from "@hikae/ledger-core/taskMetrics";
import {readTaskEvents, readTasks, TASK_LEDGER, type TaskLifecycleEvent, type TaskRow} from "./tasks.ts";

// Host monitor alerts share the task ledger but flap on their own; Performance Monitoring charts them.
const isHostAlert = (id: string) => id.startsWith("host-resource:");

/** A Task older than the lifecycle log starts at its intake, unless it was closed before the log: that close time is unknown. */
export function tasksFromEvents(events: TaskLifecycleEvent[], rows: Pick<TaskRow, "id" | "ball" | "intake_at">[] = []): Task[] {
  const created = new Map<string, number>(), changes = new Map<string, {id: string, at: number, state: "OPEN" | "CLOSED"}[]>();
  for (const [index, event] of events.entries()) {
    const at = Date.parse(event.at);
    if (!event.id || isHostAlert(event.id) || !Number.isFinite(at)) continue;
    if (event.kind === "created") { if (!created.has(event.id)) created.set(event.id, at); continue; }
    const list = changes.get(event.id) ?? [];
    list.push({id: event.id + "#" + index, at, state: event.kind === "closed" ? "CLOSED" : "OPEN"});
    changes.set(event.id, list);
  }
  for (const row of rows) {
    const at = Date.parse(row.intake_at), first = changes.get(row.id)?.[0];
    if (created.has(row.id) || isHostAlert(row.id) || !Number.isFinite(at)) continue;
    if (first ? first.state === "CLOSED" : row.ball !== "done") created.set(row.id, at);
  }
  return [...created].map(([id, at]) => taskTransitions(id, at, (changes.get(id) ?? []).filter(change => change.at >= at)));
}

export function taskSnapshot(path = TASK_LEDGER, until = Date.now()) {
  const start = dayStart(until) - 30 * DAY, tasks = tasksFromEvents(readTaskEvents(path), readTasks(path));
  return {schema: 2, start, until, tasks: tasks.length, daily: taskBuckets(tasks, start, until, DAY), hourly: taskBuckets(tasks, start, until, HOUR)};
}
