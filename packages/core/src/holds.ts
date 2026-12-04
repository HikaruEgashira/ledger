// Holds: why an item (or the whole provider) is not being worked on. The union of ledger's doctor holds, task HOLD
// answers and escalation refusals with a host's label holds, provider hold, failure-count holds and leases.

export const HOLD_REASONS = [
  // queue-side holds (a local queue: drafts, scopes, parked or dispatched items)
  "draft", "scope_excluded", "approved_at_head", "merge_loop", "parked", "dispatched_to_human", "escalation_refused",
  // store-side holds (labels, provider back-off, failure counts, leases)
  "human_label", "bot_label", "provider", "repair_failures", "triage_failures", "lease", "lock",
  // both
  "owner_hold",
] as const;
export type HoldReason = (typeof HOLD_REASONS)[number];

export interface Hold {
  /** Item URL, or "provider" for a provider-wide hold. */
  key: string;
  reason: HoldReason;
  /** Who set it: a human answer, the agent, or the host. */
  by: "human" | "auto" | "host";
  at: string;
  /** ISO time the hold expires (leases, provider back-off); absent = until cleared. */
  until?: string;
  /** For holds tied to a head (owner Hold, approved_at_head): a new head releases the hold. */
  head_sha?: string;
  note?: string;
}

export const HUMAN_HOLD_LABEL = "factory:paused";
export const BOT_HOLD_LABEL = "factory:held";

/** Active at `now` for the item's current head. */
export function holdActive(h: Hold, now: number, headSha?: string): boolean {
  if (h.until && Date.parse(h.until) <= now) return false;
  if (h.head_sha && headSha && h.head_sha !== headSha) return false;
  return true;
}

/** Holds a label set implies (a host stores holds as labels). */
export function labelHolds(key: string, labels: Iterable<string>, at: string): Hold[] {
  const s = new Set([...labels].map((l) => l.toLowerCase()));
  const out: Hold[] = [];
  if (s.has(HUMAN_HOLD_LABEL)) out.push({ key, reason: "human_label", by: "human", at });
  if (s.has(BOT_HOLD_LABEL)) out.push({ key, reason: "bot_label", by: "auto", at });
  return out;
}
