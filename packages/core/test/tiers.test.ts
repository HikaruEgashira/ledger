import assert from "node:assert/strict";
import { test } from "bun:test";
import { evolve, seedFor, tierFor } from "../src/index.ts";

const OPUS = "opus", SONNET = "sonnet", HAIKU = "haiku";
const policy = {
  ladder: [HAIKU, SONNET, OPUS], default: SONNET, promote: { min: 10, rate: 0.9 }, demote: { min: 5, rate: 0.7 }, cooldown_days: 14,
  scopes: { heavy: { model: OPUS, gated: true }, review: { model: SONNET, gated: true }, trivial: { model: HAIKU, gated: true }, pentest: { model: OPUS } },
};
const COOLDOWN_MS = 14 * 86_400_000;
const o = (scope, model, ok, i) => ({ scope, model, ok, at: new Date(1000 + i).toISOString() });
const many = (scope, model, okN, failN) =>
  [...Array(okN)].map((_, i) => o(scope, model, true, i)).concat([...Array(failN)].map((_, i) => o(scope, model, false, okN + i)));

test("seed and default", () => {
  assert.equal(seedFor("heavy", policy), OPUS);
  assert.equal(seedFor("new", policy), SONNET);
});

test("promotes a reliable scope one tier cheaper", () => {
  const { learned, changes } = evolve(many("heavy", OPUS, 10, 0), {}, 10_000, policy);
  assert.equal(learned.heavy.model, SONNET);
  assert.equal(changes.length, 1);
  assert.deepEqual(tierFor("heavy", learned, policy), { model: SONNET, seed: OPUS, source: "learned" });
});

test("demotes a failing tier and holds it through the cooldown", () => {
  const start = { review: { model: HAIKU, at: new Date(0).toISOString(), reason: "promote" } };
  const { learned } = evolve(many("review", HAIKU, 1, 4), start, 10_000, policy);
  assert.equal(tierFor("review", learned, policy).model, SONNET);
  const later = many("review", SONNET, 10, 0).map((x) => ({ ...x, at: new Date(20_000).toISOString() }));
  assert.deepEqual(evolve(later, learned, 20_000, policy).changes, []);
  assert.equal(evolve(later, learned, 10_000 + COOLDOWN_MS + 30_000, policy).learned.review.model, HAIKU);
});

test("ungated scopes, too few runs, the cheapest tier and unknown learned models", () => {
  assert.deepEqual(evolve(many("pentest", OPUS, 20, 0), {}, 0, policy).changes, []);
  assert.deepEqual(evolve(many("review", SONNET, 9, 0), {}, 0, policy).changes, []);
  assert.deepEqual(evolve(many("trivial", HAIKU, 20, 0), {}, 0, policy).changes, []);
  assert.equal(tierFor("heavy", { heavy: { model: "gpt-x", at: "", reason: "" } }, policy).model, OPUS);
});

test("a custom gate (ledger gates by outcome kind)", () => {
  const two = { ...policy, ladder: [HAIKU, "default"], default: "default", scopes: {} };
  const runs = many("authored-x", "default", 10, 0);
  assert.deepEqual(evolve(runs.map((r) => ({ ...r, kind: "review" })), {}, 0, two, { gate: (r) => r.kind === "authored" }).changes, []);
  assert.equal(evolve(runs.map((r) => ({ ...r, kind: "authored" })), {}, 0, two, { gate: (r) => r.kind === "authored" }).learned["authored-x"].model, HAIKU);
});
