import { doneAt, RANGE, type Card, type Unit } from "./dashboard.ts";

export type Phase = "added" | "approved" | "merged";
export interface Segment {
  phase: Phase;
  from: number;
  to: number;
}
export interface Lane {
  card: Card;
  start: number;
  end: number;
  open: boolean;
  segments: Segment[];
}

const ms = (v: string | null) => (v && !Number.isNaN(Date.parse(v)) ? Date.parse(v) : null);

// One lane per card overlapping [now - window, now]; phases split at approved/merged, ending at done or now.
export function lanes(cards: Card[], unit: Unit, now = Date.now()): { from: number; to: number; lanes: Lane[] } {
  const from = now - RANGE[unit] * (unit === "week" ? 7 : 1) * 864e5;
  const out: Lane[] = [];
  for (const card of cards) {
    const start = ms(card.added_at);
    if (start === null || start > now) continue;
    const done = ms(doneAt(card));
    const end = Math.min(done ?? now, now);
    if (end < from) continue;
    const cuts: [Phase, number | null][] = [
      ["added", start],
      ["approved", ms(card.approved_at)],
      ["merged", ms(card.merged_at)],
    ];
    const marks = cuts.filter((c): c is [Phase, number] => c[1] !== null && c[1] >= start && c[1] <= end);
    const segments = marks
      .map(([phase, t], i) => ({ phase, from: Math.max(t, from), to: Math.max(Math.min(marks[i + 1]?.[1] ?? end, end), from) }))
      .filter((s) => s.to > s.from);
    out.push({ card, start, end, open: done === null, segments });
  }
  out.sort((a, b) => b.start - a.start);
  return { from, to: now, lanes: out };
}
