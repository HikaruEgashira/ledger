import { asciiLower } from "./review-request.js";

// What a PR waits on before a verdict or a merge, as gates from any provider (CI, a review agent such as CodeRabbit,
// CODEOWNERS, draft, a stack's members). Proved in formal/Formal/Gate.lean; check-core.ts compares the two.

/** pass: satisfied. pending: not yet. fail: says no. unavailable: the provider cannot answer (rate limit, outage). */
export type GateState = "pass" | "pending" | "fail" | "unavailable";

export interface Gate {
  /** Provider name ("ci:build", "review-agent:CodeRabbit", "draft", "codeowners", ...); never read by the decision. */
  source: string;
  /** required: the verdict waits on it. advisory: helps when it answers, never holds the PR when it cannot. */
  required: boolean;
  state: GateState;
  /** Minutes the gate has been in its state. */
  age: number;
}

/** Minutes an advisory gate may stay pending before it counts as unavailable. */
export const ADVISORY_TIMEOUT_MIN = 60;

export type GateDecision = "go" | "wait" | "blocked";

/** Lean `effective`: an advisory gate that failed, cannot answer, or timed out drops out (null). */
export function effective(g: Gate, timeout = ADVISORY_TIMEOUT_MIN): GateState | null {
  if (g.required) return g.state;
  if (g.state === "pass" || g.state === "fail" || g.state === "unavailable") return null;
  return g.age > timeout ? null : "pending";
}

/** Lean `decide`: a required failure or unavailability blocks; anything still pending waits; otherwise go. */
export function decideGates(gates: Gate[], timeout = ADVISORY_TIMEOUT_MIN): GateDecision {
  const states = gates.map((g) => effective(g, timeout));
  if (states.some((s) => s === "fail" || s === "unavailable")) return "blocked";
  if (states.some((s) => s === "pending")) return "wait";
  return "go";
}

/** Lean `compose`: a stack goes only when every member goes; any blocked member blocks it. */
export function composeDecisions(ds: GateDecision[]): GateDecision {
  if (ds.includes("blocked")) return "blocked";
  if (ds.includes("wait")) return "wait";
  return "go";
}

/** Check names whose provider is a review agent (advisory), from config `review_agents`. */
export const DEFAULT_REVIEW_AGENTS = ["CodeRabbit"];

export interface CheckLike { name: string; state: "success" | "pending" | "failure"; since?: string }

/** A PR's checks as gates: review agents are advisory, everything else required. */
export function checkGates(checks: CheckLike[], now: number, agents: string[] = DEFAULT_REVIEW_AGENTS): Gate[] {
  const isAgent = new Set(agents.map((a) => asciiLower(a)));
  return checks.map((c) => {
    const since = c.since ? Date.parse(c.since) : NaN;
    return {
      source: c.name,
      required: !isAgent.has(asciiLower(c.name)),
      state: c.state === "success" ? "pass" : c.state === "pending" ? "pending" : "fail",
      age: Number.isFinite(since) ? Math.max(0, Math.floor((now - since) / 60_000)) : 0,
    };
  });
}

/** Whether a check is one the host configured as passing only after an approval (`name` or `workflow / name`, any case). */
export const approvalGated = (name: string | undefined, gated: string[]): boolean => {
  if (!name) return false;
  const n = asciiLower(name.trim());
  return gated.some((g) => { const x = asciiLower(g); return n === x || n.endsWith(" / " + x); });
};

/** Checks that still hold the verdict, named as the evaluator reports them. */
/** Approval-gated checks (config) are dropped first: they never fail or hold a verdict (Lean RQ23). */
export function blockingChecks(checks: CheckLike[], now: number, agents: string[] = DEFAULT_REVIEW_AGENTS, timeout = ADVISORY_TIMEOUT_MIN, gated: string[] = []): { failed: string[]; pending: string[] } {
  const gates = checkGates(checks.filter((c) => !approvalGated(c.name, gated)), now, agents);
  const failed: string[] = [], pending: string[] = [];
  for (const g of gates) {
    const s = effective(g, timeout);
    if (s === "fail" || s === "unavailable") failed.push(g.source);
    else if (s === "pending") pending.push(g.source);
  }
  return { failed, pending };
}

/** Facts `stackDecision` reads (Lean `StackFacts`); the chain itself is built by the host from base/head refs. */
export interface StackFacts {
  baseKnown: boolean;
  /** A standalone PR or the default-branch root of a fork. */
  single: boolean;
  /** Another PR also stacks on a member: not a line. */
  branching: boolean;
  rootOnDefault: boolean;
  isTop: boolean;
  /** Each member's own decision ("go" = mergeable). */
  members: GateDecision[];
}

/** Lean `stackDecision`: stacked PRs land together, acted on from the top once every member goes. */
export function stackDecision(f: StackFacts): "single" | "stack" | "skip" {
  if (!f.baseKnown) return "skip";
  if (f.single) return "single";
  if (f.branching) return "skip";
  if (!f.rootOnDefault || !f.isTop) return "skip";
  return composeDecisions(f.members) === "go" ? "stack" : "skip";
}

export interface StackNode { repository: string; base_ref?: string; head_ref?: string }

/** Lean `stackOf`: own PRs chained by base→head in one repo, bottom first; walks down by the first PR whose head is
 * the current base, up while exactly one PR stacks on the current head, never revisiting a member. */
export function stackOf<R extends StackNode>(row: R, all: R[]): R[] {
  const same = all.filter((r) => r.repository === row.repository && r.head_ref);
  const chain = [row];
  for (let cur = row; ; ) {
    const below = same.find((r) => r.head_ref === cur.base_ref);
    if (!below || chain.includes(below)) break;
    chain.unshift((cur = below));
  }
  for (let cur = row; ; ) {
    const above = same.filter((r) => r.base_ref === cur.head_ref);
    if (above.length !== 1 || chain.includes(above[0]!)) break;
    chain.push((cur = above[0]!));
  }
  return chain;
}
