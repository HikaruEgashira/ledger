// When a waiting job may start, which runner takes it, and which ready jobs get the free slots.
// Proved in formal/Formal/Start.lean; check-core.ts compares the two. Every reason a job does not start is a StartHold
// or a HostHold: a new one is a new member here, and the comparison fails until the model has it too.

/** Why one waiting job must not start now, in the order they are reported. */
export const START_HOLDS = ["backoff", "delivery_backlog", "deny_list", "preflight", "provider_pause", "ci_pending", "burst_cap", "debounce", "unchanged"] as const;
export type StartHold = (typeof START_HOLDS)[number];
/** Why no job may start on this host now. */
export const HOST_HOLDS = ["not_ready", "host_paused", "github_budget"] as const;
export type HostHold = (typeof HOST_HOLDS)[number];

/** Epoch ms until which each reason holds; 0 = it does not apply, Infinity = no time ends it. */
export type HoldUntil<H extends string> = Record<H, number>;
export type RunBrake = "ci_pending" | "burst_cap" | "debounce" | "unchanged";

export interface StartFacts {
  until: HoldUntil<StartHold>;
  /** Resumes the session of a run that already started: no run brake applies. */
  nudge: boolean;
  /** A human event since the last start: someone is waiting, so only a running CI still holds. */
  trigger: boolean;
}

const skipped = (f: StartFacts, h: StartHold): boolean =>
  h === "ci_pending" ? f.nudge : h === "burst_cap" || h === "debounce" || h === "unchanged" ? f.nudge || f.trigger : false;

export const startHold = (f: StartFacts, now: number): StartHold | null =>
  START_HOLDS.find((h) => now < f.until[h] && !skipped(f, h)) ?? null;
export const hostHold = (until: HoldUntil<HostHold>, now: number): HostHold | null => HOST_HOLDS.find((h) => now < until[h]) ?? null;

export const UNCHANGED_CAP = 16;
/** Each further start on the same inputs doubles the hold, up to UNCHANGED_CAP times. */
export const unchangedHold = (ms: number, streak: number): number => ms * Math.min(UNCHANGED_CAP, 2 ** Math.max(0, streak - 1));

export interface RouteFacts {
  /** An escalate runner is configured. */
  configured: boolean;
  /** A worker handed this job off to it. */
  handedOff: boolean;
  /** This start is the job's last attempt. */
  last: boolean;
  /** The kind's own runner is on the same provider. */
  sameRunner: boolean;
  /** The escalate runner's provider is at its usage limit. */
  limited: boolean;
}
/** The escalate runner takes a hand-off, and a last attempt unless only its provider is at its usage limit. */
export const runsEscalated = (r: RouteFacts): boolean => r.configured && (r.handedOff || (r.last && (r.sameRunner || !r.limited)));

/** Times an exhausted non-task job gets a fresh budget after another worker succeeds (outage recovered). */
export const MAX_REVIVALS = 3;
/** RQ22: a requested review still on the queue owes a verdict even after a clean exit. */
export const revivable = (j: { state: string; peer_ok?: boolean; exit_code?: number | null; requested?: boolean; kind?: string; revivals?: number }): boolean =>
  j.kind !== "task" && j.state === "exhausted" && !j.peer_ok && (j.exit_code !== 0 || (!j.kind && !!j.requested)) && (j.revivals ?? 0) < MAX_REVIVALS;

/** Ready jobs, best first, that get the free slots; `cap` limits each kind and a review has none. */
export function pickStarts<J extends { kind?: string }>(ready: J[], busy: Record<string, number>, cap: (kind: string) => number, slots: number): J[] {
  const n = { ...busy };
  return ready.filter((j) => !j.kind || (n[j.kind] = (n[j.kind] ?? 0) + 1) <= cap(j.kind)).slice(0, Math.max(0, slots));
}
