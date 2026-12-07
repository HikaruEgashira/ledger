import {DAY, HOUR, dayStart, taskBuckets, taskTransitions, type Task} from "@hikae/ledger-core/taskMetrics";
import {readTaskEvents, TASK_LEDGER, type TaskLifecycleEvent} from "./tasks.ts";

// Tasks whose creation predates the lifecycle log have no history and stay out of the metrics.
export function tasksFromEvents(events: TaskLifecycleEvent[]): Task[] {
  const created = new Map<string, number>(), changes = new Map<string, {id: string, at: number, state: "OPEN" | "CLOSED"}[]>();
  for (const [index, event] of events.entries()) {
    const at = Date.parse(event.at);
    if (!event.id || !Number.isFinite(at)) continue;
    if (event.kind === "created") { if (!created.has(event.id)) created.set(event.id, at); continue; }
    const list = changes.get(event.id) ?? [];
    list.push({id: event.id + "#" + index, at, state: event.kind === "closed" ? "CLOSED" : "OPEN"});
    changes.set(event.id, list);
  }
  return [...created].map(([id, at]) => taskTransitions(id, at, (changes.get(id) ?? []).filter(change => change.at >= at)));
}

export function taskSnapshot(path = TASK_LEDGER, until = Date.now()) {
  const start = dayStart(until) - 30 * DAY, tasks = tasksFromEvents(readTaskEvents(path));
  return {schema: 2, start, until, tasks: tasks.length, daily: taskBuckets(tasks, start, until, DAY), hourly: taskBuckets(tasks, start, until, HOUR)};
}
