// Polling cadence learned from when humans actually write to me: busy hours poll at the base interval, quiet hours slower.
import type { Database } from "bun:sqlite";

/** [weekday | weekend][hour] message counts in the given zone. */
export type Profile = number[][];

const HOURS = 24;
const parts = (t: number, tz: string) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", hour: "numeric", hourCycle: "h23" }).formatToParts(t).map((x) => [x.type, x.value]));
  return { day: p.weekday === "Sat" || p.weekday === "Sun" ? 1 : 0, hour: Number(p.hour) % HOURS };
};

export function profile(times: number[], tz: string): Profile {
  const out = [Array(HOURS).fill(0), Array(HOURS).fill(0)];
  for (const t of times) {
    if (!Number.isFinite(t)) continue;
    const { day, hour } = parts(t, tz);
    out[day]![hour]! += 1;
  }
  return out;
}

/** Human message times from synced work-tool threads (their own timestamps, not when a sync saw them). */
export function humanTimes(db: Database, self: string[] = []): number[] {
  const out: number[] = [];
  for (const { messages } of db.query<{ messages: string }, []>("select messages from threads").all()) {
    try {
      for (const m of JSON.parse(messages) as { author?: string; at?: string }[])
        if (m.at && !self.includes(m.author ?? "")) out.push(Date.parse(m.at));
    } catch {}
  }
  return out;
}

/**
 * Interval for `now`: base × peak rate / this hour's rate, capped at `maxMs`.
 * The hour is smoothed with its neighbours and one pseudo-event, so a sparse history never yields a zero rate.
 */
export function cadenceMs(p: Profile, now: number, tz: string, baseMs: number, maxMs: number): number {
  const rate = (day: number, h: number) => {
    const row = p[day]!;
    return (row[(h + HOURS - 1) % HOURS]! + 2 * row[h]! + row[(h + 1) % HOURS]!) / 4 + 0.25;
  };
  let peak = 0;
  for (const d of [0, 1]) for (let h = 0; h < HOURS; h++) peak = Math.max(peak, rate(d, h));
  const { day, hour } = parts(now, tz);
  return Math.round(Math.min(maxMs, Math.max(baseMs, (baseMs * peak) / rate(day, hour))));
}
