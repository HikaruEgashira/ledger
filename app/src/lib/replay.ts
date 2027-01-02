// Replays the recorded runs under another start policy (after Dream-RSI: one world per recorded day, no agent is run).
// A start the policy would have held either happens later or, when the item moved on first, never; the outcome is the recorded
// one. A policy can be judged only on starts that history contains, so looser brakes show no gain here.
import { startHold } from "../../../packages/core/src/start.ts";
import { NO_HOLD, runBrakes, type LearnedPolicy, type RunPolicy, type RunRecord } from "./run-budget.ts";

interface Attempt { start: RunRecord; at: number; took: number; exit: RunRecord; settled: boolean }
export interface Score { score: number; settled: number; starts: number; delay_hours: number }
/** What one start and one hour of waiting cost against one settled item. */
export const COST = { start: 0.1, hour: 0.05 };
const HOUR = 3_600_000;
/** Kinds whose exit code is a live check that the item left my side. */
const CHECKED = new Set(["authored", "task"]);

/** World (UTC day) -> item -> its attempts that reached a model, in order. */
export function worlds(runs: RunRecord[]): Map<string, Attempt[][]> {
  const items = new Map<string, RunRecord[]>();
  for (const r of [...runs].sort((a, b) => a.at.localeCompare(b.at))) {
    const k = `${r.at.slice(0, 10)} ${r.kind ?? "review"}|${r.url}`;
    (items.get(k) ?? items.set(k, []).get(k)!).push(r);
  }
  const out = new Map<string, Attempt[][]>();
  for (const [key, rs] of items) {
    const attempts: Attempt[] = [];
    for (const [i, r] of rs.entries()) {
      const exit = rs[i + 1];
      if (r.event !== "start" || r.updated === undefined || exit?.event !== "exit" || exit.turns === undefined) continue;
      const again = rs.slice(i + 2).find((x) => x.event === "start");
      // A clean review restarted on the same inputs had settled nothing.
      const repeated = !CHECKED.has(r.kind ?? "review") && again?.head === r.head && again?.updated === r.updated && again?.trigger === r.trigger;
      attempts.push({ start: r, at: Date.parse(r.at), took: Date.parse(exit.at) - Date.parse(r.at), exit, settled: exit.exit_code === 0 && !repeated });
    }
    const day = key.slice(0, 10);
    if (attempts.length) (out.get(day) ?? out.set(day, []).get(day)!).push(attempts);
  }
  return out;
}

function replayItem(attempts: Attempt[], policy: (kind?: string) => RunPolicy): Omit<Score, "score"> {
  const ran: RunRecord[] = [], out = { settled: 0, starts: 0, delay_hours: 0 };
  for (const [i, a] of attempts.entries()) {
    const { url, kind, head = "", updated = "", trigger } = a.start, next = attempts[i + 1]?.at ?? Infinity;
    // The recorded start had already waited for its CI, which the runs do not date.
    const b = runBrakes(ran, policy, a.at)({ url, kind: kind === "review" ? undefined : kind, head, updated, trigger, requested: !!trigger, enqueued_at: new Date(0).toISOString() });
    let at = a.at;
    for (let hold; at < next && (hold = startHold({ ...b, until: { ...NO_HOLD, ...b.until } }, at)); ) at = { ...NO_HOLD, ...b.until }[hold];
    if (at >= next || at === Infinity) continue;
    ran.push({ ...a.start, at: new Date(at).toISOString() }, { ...a.exit, at: new Date(at + a.took).toISOString() });
    out.starts++;
    if (a.settled) out.settled++;
    out.delay_hours += (at - a.at) / HOUR;
  }
  return out;
}

export function replay(history: Map<string, Attempt[][]>, policy: (kind?: string) => RunPolicy): Score {
  const total = { score: 0, settled: 0, starts: 0, delay_hours: 0 };
  for (const items of history.values()) {
    const w = { settled: 0, starts: 0, delay_hours: 0 };
    let attempts = 0;
    for (const item of items) {
      const r = replayItem(item, policy);
      attempts += item.length;
      w.settled += r.settled; w.starts += r.starts; w.delay_hours += r.delay_hours;
    }
    total.settled += w.settled; total.starts += w.starts; total.delay_hours += w.delay_hours;
    total.score += (w.settled - COST.start * w.starts - COST.hour * w.delay_hours) / attempts / history.size;
  }
  return total;
}

/** The best candidate that settles no less than the current policy, which is itself a candidate; null keeps the current one. */
export function select(current: Score, candidates: { policy: LearnedPolicy; score: Score }[]): { policy: LearnedPolicy; score: Score } | null {
  let best: { policy: LearnedPolicy; score: Score } | null = null;
  for (const c of candidates)
    if (c.score.settled >= current.settled && c.score.score > (best?.score.score ?? current.score) + 1e-9) best = c;
  return best;
}
