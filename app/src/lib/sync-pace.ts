// When the agent-driven task sync may start its model: never into a usage limit, and less often while it finds nothing.
import { join } from "node:path";
import * as store from "./store.ts";

export type Phase = "main" | "keyword" | "mention";
const MIN = 60_000;
/** Longest gap between runs that keep finding nothing; the first new item returns the phase to its job's cadence. */
export const MAX_GAP_MS: Record<Phase, number> = { mention: 15 * MIN, main: 30 * MIN, keyword: 30 * MIN };

export interface Pace { quiet: number; next_at: number }
const pacePath = (root: string) => join(root, "task_sync_pace");
export const readPace = (root: string): Partial<Record<Phase, Pace>> => store.map<Pace>(pacePath(root));

/** Doubles the gap per run in a row that changed nothing. */
export function nextPace(prev: Pace | undefined, changed: boolean, now: number, phase: Phase): Pace {
  if (changed) return { quiet: 0, next_at: 0 };
  const quiet = (prev?.quiet ?? 0) + 1;
  return { quiet, next_at: now + Math.min(MIN * 2 ** Math.min(quiet, 10), MAX_GAP_MS[phase]) };
}

/** Mention and main runs overlap, so each writes only its own phase. */
export function writePace(root: string, phase: Phase, pace: Pace): void {
  store.updateMap<Pace>(pacePath(root), (m) => ({ ...m, [phase]: pace }));
}
