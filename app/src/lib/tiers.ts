#!/usr/bin/env bun
// Self-improving model routing: each scope is a module whose model is promoted to haiku or demoted back only through a verifier gate.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { evolve as coreEvolve, type Learned as CoreLearned, type TierPolicy } from "../../../packages/core/src/tiers.ts";

const ROOT = resolve(import.meta.dir, "../../..");
export const OUTCOMES = join(ROOT, "logs/tiers/outcomes.jsonl");
export const LEARNED = join(ROOT, "logs/tiers/learned.json");

export interface Tier {
  model: string;
  effort: string;
}
export const HAIKU: Tier = { model: "haiku", effort: "high" };
// Seeds; learned entries override them, including demotions back to worker_command.
export const SCOPE_MODEL: Record<string, Tier> = {
  "authored-conflicting": HAIKU,
  "authored-needs_reviewer": HAIKU,
  watched: HAIKU,
  // Orchestrating a staged ticket needs more than haiku; sonnet is off the haiku/default ladder, so evolve() never moves it.
  drive: { model: "sonnet", effort: "high" },
};
// Only kinds whose exit code is a live re-check (the ball left the author / task closed) are a trustworthy verifier.
export const GATED_KINDS = new Set(["authored", "task"]);
export const PROMOTE = { min: 10, rate: 0.9 };
export const DEMOTE = { min: 5, rate: 0.7 };
export const COOLDOWN_MS = 14 * 86_400_000;

export interface Outcome {
  scope: string;
  kind: string;
  model: string;
  ok: boolean;
  at: string;
}
export interface Learned {
  [scope: string]: { tier: Tier | null; at: string; reason: string };
}

export function tierFor(scope: string, learned: Learned = readLearned()): Tier | undefined {
  const l = learned[scope];
  return l ? (l.tier ?? undefined) : SCOPE_MODEL[scope];
}

export function record(o: Outcome, path = OUTCOMES) {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, JSON.stringify(o) + "\n");
}

export function readLearned(path = LEARNED): Learned {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return {};
  }
}

// The ladder policy is the shared core (@hikae/ledger-core, docs/core-sdk.md); ledger is the two-step ladder
// [haiku, default] gated by outcome kind. "default" stands for worker_command (a learned `tier: null`).
const DEFAULT = "default";
const policy = (): TierPolicy => ({
  ladder: [HAIKU.model, DEFAULT],
  default: DEFAULT,
  promote: PROMOTE,
  demote: DEMOTE,
  cooldown_days: COOLDOWN_MS / 86_400_000,
  scopes: Object.fromEntries(Object.entries(SCOPE_MODEL).map(([k, t]) => [k, { model: t.model }])),
});

/** One gated step per scope: judge only outcomes since its last change, so a new tier is evaluated on its own runs. */
export function evolve(outcomes: Outcome[], learned: Learned, now = Date.now()): { learned: Learned; changes: string[] } {
  const unified: CoreLearned = Object.fromEntries(
    Object.entries(learned).map(([k, v]) => [k, { model: v.tier?.model ?? DEFAULT, at: v.at, reason: v.reason }]),
  );
  const runs = outcomes.map((o) => ({ ...o, model: o.model === HAIKU.model ? HAIKU.model : DEFAULT }));
  const r = coreEvolve(runs, unified, now, policy(), { gate: (o) => GATED_KINDS.has(o.kind ?? "") });
  const next: Learned = { ...learned };
  for (const [k, v] of Object.entries(r.learned))
    if (v !== unified[k]) next[k] = { tier: v.model === HAIKU.model ? HAIKU : null, at: v.at, reason: v.reason };
  return { learned: next, changes: r.changes };
}

export function readOutcomes(path = OUTCOMES): Outcome[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((l) => {
      try {
        return [JSON.parse(l) as Outcome];
      } catch {
        return [];
      }
    });
}

if (import.meta.main) {
  const { learned, changes } = evolve(readOutcomes(), readLearned());
  mkdirSync(dirname(LEARNED), { recursive: true });
  writeFileSync(LEARNED, JSON.stringify(learned, null, 2) + "\n");
  console.log(changes.length ? changes.join("\n") : "tiers: no change");
}
