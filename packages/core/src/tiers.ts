// Self-improving model routing. A scope starts on its seed model; evolve() moves a gated scope one step toward the
// cheap end of the ladder (promote) only past the verifier gate, and one step toward the expensive end (demote) when
// its success rate falls. A demoted scope is held for the cooldown before it may be promoted again.

export interface TierPolicy {
  /** Models from cheapest (index 0) to most capable. */
  ladder: string[];
  /** Seed model of a scope not listed in `scopes`. */
  default: string;
  promote: { min: number; rate: number };
  demote: { min: number; rate: number };
  cooldown_days: number;
  /** Judge only the latest N runs of a scope's current tier, so a fixed past incident ages out. Default: all. */
  window?: number;
  scopes: Record<string, { model: string; gated?: boolean; effort?: string }>;
  /** Default reasoning effort (ledger passes it to the worker; a host omits it). */
  effort?: string;
}

export interface Outcome {
  scope: string;
  /** Model that served the run; empty when unknown (treated as the current tier). */
  model: string;
  ok: boolean;
  /** ISO timestamp. */
  at: string;
  kind?: string;
}

export interface LearnedEntry {
  model: string;
  at: string;
  reason: string;
}
export type Learned = Record<string, LearnedEntry>;

export interface Tier {
  model: string;
  seed: string;
  source: "seed" | "learned";
  effort?: string;
}

export interface EvolveOptions {
  /** Which outcomes count as verifier evidence. Default: the scope is `gated` in the policy. */
  gate?: (o: Outcome) => boolean;
}

const DAY_MS = 86_400_000;

export const seedFor = (scope: string, policy: TierPolicy): string => policy.scopes[scope]?.model || policy.default;

/** The learned tier when one is recorded and on the ladder, else the seed. */
export function tierFor(scope: string, learned: Learned | undefined, policy: TierPolicy): Tier {
  const seed = seedFor(scope, policy);
  const model = learned?.[scope]?.model;
  const effort = policy.scopes[scope]?.effort ?? policy.effort;
  const base = effort === undefined ? {} : { effort };
  if (model !== undefined && policy.ladder.includes(model)) return { model, seed, source: model === seed ? "seed" : "learned", ...base };
  return { model: seed, seed, source: "seed", ...base };
}

/** One gated step per scope. Only outcomes since the scope's last change are judged, so a new tier is evaluated on its own runs. */
export function evolve(
  outcomes: Outcome[],
  learned: Learned,
  now: number,
  policy: TierPolicy,
  options: EvolveOptions = {},
): { learned: Learned; changes: string[] } {
  const gate = options.gate ?? ((o: Outcome) => !!policy.scopes[o.scope]?.gated);
  const next: Learned = { ...learned };
  const changes: string[] = [];
  const byScope = new Map<string, Outcome[]>();
  for (const o of outcomes) if (gate(o)) byScope.set(o.scope, [...(byScope.get(o.scope) ?? []), o]);
  const at = new Date(now).toISOString();
  for (const [scope, all] of byScope) {
    const last = learned[scope];
    const since = last?.at ?? "";
    const current = tierFor(scope, learned, policy).model;
    const runs = all.filter((o) => o.at > since && (!o.model || o.model === current)).slice(-(policy.window ?? Infinity));
    if (!runs.length) continue;
    const ok = runs.filter((r) => r.ok).length;
    const rate = ok / runs.length;
    const step = policy.ladder.indexOf(current);
    const record = `${ok}/${runs.length}`;
    if (step < policy.ladder.length - 1 && runs.length >= policy.demote.min && rate < policy.demote.rate) {
      const model = policy.ladder[step + 1]!;
      next[scope] = { model, at, reason: `demote: ${current} ok ${record}` };
      changes.push(`${scope}: ${current} -> ${model} (${next[scope]!.reason})`);
    } else if (step > 0 && runs.length >= policy.promote.min && rate >= policy.promote.rate) {
      if (last?.reason?.startsWith("demote") && now - Date.parse(last.at) < policy.cooldown_days * DAY_MS) continue;
      const model = policy.ladder[step - 1]!;
      next[scope] = { model, at, reason: `promote: ${current} ok ${record}` };
      changes.push(`${scope}: ${current} -> ${model} (${next[scope]!.reason})`);
    }
  }
  return { learned: next, changes };
}

/** Route for a run: the tier, the seed as fallback when a provider refuses the tier, and a log-safe reason. */
export function route(scope: string, learned: Learned | undefined, policy: TierPolicy): { model: string; fallback: string; reason: string; effort?: string } {
  const t = tierFor(scope, learned, policy);
  const name = String(scope).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "unknown";
  return { model: t.model, fallback: t.seed, reason: `tier:${name}:${t.source}`, ...(t.effort === undefined ? {} : { effort: t.effort }) };
}

/** ledger's legacy learned entry {tier: {model, effort} | null} -> unified entry; null means demoted to `fallbackModel`. */
export function fromLegacyLearned(
  legacy: Record<string, { tier: { model: string } | null; at: string; reason: string }>,
  fallbackModel: string,
): Learned {
  return Object.fromEntries(Object.entries(legacy).map(([k, v]) => [k, { model: v.tier?.model ?? fallbackModel, at: v.at, reason: v.reason }]));
}
