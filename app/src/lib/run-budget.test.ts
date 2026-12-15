import { describe, expect, it } from "bun:test";
import { runGate, runPolicy, runUsage, type RunRecord } from "./run-budget.ts";

const NOW = Date.parse("2026-12-09T12:00:00Z");
const ago = (m: number) => new Date(NOW - m * 60_000).toISOString();
const policy = runPolicy({ claude_daily_usd: 10 });
const job = { url: "u", head: "h1", updated: "t|ci:green", enqueued_at: ago(1) };
const start = (m: number, head = "h1"): RunRecord => ({ event: "start", at: ago(m), url: "u", head });

describe("runGate", () => {
  it("debounces from the last exit on the same head, not on a new head", () => {
    const exit = (m: number): RunRecord => ({ event: "exit", at: ago(m), url: "u" });
    const gate = runGate([start(40), exit(5)], policy, NOW);
    expect(gate(job)).toBe("debounce");
    expect(gate({ ...job, head: "h2" })).toBeNull();
    expect(runGate([start(40), exit(11)], policy, NOW)(job)).toBeNull();
  });
  it("holds a restart on unchanged inputs after a clean exit until the PR or CI moves", () => {
    const seen = { ...start(70), updated: job.updated };
    const exit = (m: number, code = 0): RunRecord => ({ event: "exit", at: ago(m), url: "u", exit_code: code });
    expect(runGate([seen, exit(20)], policy, NOW)(job)).toBe("unchanged");
    expect(runGate([seen, exit(20)], policy, NOW)({ ...job, updated: "t2|ci:green", requested: true })).toBeNull();
    expect(runGate([seen, exit(20)], policy, NOW)({ ...job, updated: "t2|ci:green", kind: "authored" })).toBeNull();
    // An unrequested review: only updatedAt moved (comments, peers' reviews), so head and CI are unchanged.
    expect(runGate([seen, exit(20)], policy, NOW)({ ...job, updated: "t2|ci:green" })).toBe("unchanged");
    expect(runGate([seen, exit(20)], policy, NOW)({ ...job, updated: "t2|ci:failure:test" })).toBeNull();
    expect(runGate([seen, exit(20, 1)], policy, NOW)(job)).toBeNull();
    expect(runGate([seen, exit(61)], policy, NOW)(job)).toBeNull();
    expect(runGate([start(70), exit(20)], policy, NOW)(job)).toBeNull();
  });
  it("locks a URL after a burst of starts within the window, and frees it as they age out", () => {
    expect(runGate([1, 2, 3].map((i) => start(60 * i, `h${i + 1}`)), policy, NOW)(job)).toBe("burst_cap");
    expect(runGate([1, 2, 5].map((i) => start(60 * i, `h${i + 1}`)), policy, NOW)(job)).toBeNull();
  });
  it("holds a review while CI is pending, up to the hold limit", () => {
    const gate = runGate([], policy, NOW);
    expect(gate({ ...job, updated: "t|ci:pending" })).toBe("ci_pending");
    expect(gate({ ...job, updated: "t|ci:pending", enqueued_at: ago(121) })).toBeNull();
    expect(gate({ ...job, kind: "authored", updated: "t|ci:pending" })).toBeNull();
  });
  it("over the Claude budget only requested reviews start", () => {
    const gate = runGate([{ event: "exit", at: ago(5), url: "x", cost_usd: 11 }], policy, NOW);
    expect(gate(job)).toBe("claude_budget");
    expect(gate({ ...job, requested: true })).toBeNull();
    expect(gate({ ...job, requested: true, kind: "task" })).toBe("claude_budget");
    expect(runGate([{ event: "exit", at: ago(5), url: "x", cost_usd: 11 }], runPolicy({}), NOW)(job)).toBeNull();
  });
  it("a new human event since the last start jumps the cap, debounce, CI hold and budget", () => {
    const runs: RunRecord[] = [...[1, 2, 3, 4, 5, 6].map((i) => ({ ...start(60 * i), trigger: "a" })), { event: "exit", at: ago(1), url: "u", cost_usd: 99 }];
    const gate = runGate(runs, policy, NOW);
    expect(gate({ ...job, trigger: "a" })).toBe("claude_budget");
    expect(gate({ ...job, trigger: "b", updated: "t|ci:pending" })).toBeNull();
    expect(runGate(runs.slice(0, 6), policy, NOW)({ ...job, trigger: "a" })).toBe("burst_cap");
  });
  it("off hours only a human event starts a run", () => {
    const night = runPolicy({ active_hours_start: 9, active_hours_end: 21, active_hours_tz: "Asia/Tokyo" }); // NOW is 21:00 JST
    const runs = [{ ...start(120), trigger: "a" }];
    expect(runGate(runs, night, NOW)({ ...job, trigger: "a" })).toBe("off_hours");
    expect(runGate(runs, night, NOW)({ ...job, trigger: "b" })).toBeNull();
    expect(runGate([], night, NOW)({ ...job, trigger: "a" })).toBeNull();
    expect(runGate([], night, NOW)(job)).toBe("off_hours");
  });
  it("a nudge resume is never held", () => {
    expect(runGate([start(1)], policy, NOW)({ ...job, nudge_session: "s" })).toBeNull();
  });
});

it("runUsage reads the session's own result line", () => {
  const out = [
    JSON.stringify({ type: "result", session_id: "other", total_cost_usd: 9 }),
    JSON.stringify({ type: "result", session_id: "s1", total_cost_usd: 0.2, num_turns: 7, modelUsage: { "claude-sonnet-5-5": {} } }),
  ].join("\n");
  expect(runUsage(out, "s1")).toEqual({ cost_usd: 0.2, turns: 7, model: "claude-sonnet-5-5" });
});

it("runUsage counts Codex completed turns for its own session", () => {
  const out = [
    JSON.stringify({ type: "turn.completed", thread_id: "other" }),
    JSON.stringify({ type: "turn.completed", thread_id: "s1" }),
    JSON.stringify({ type: "turn.completed", thread_id: "s1" }),
  ].join("\n");
  expect(runUsage(out, "s1")).toEqual({ turns: 2 });
});

it("a runner that reports no USD cost never trips the USD cap", () => {
  const gate = runGate([{ event: "exit", at: ago(1), url: "other", turns: 40, provider: "codex" }], runPolicy({ claude_daily_usd: 10 }), NOW);
  expect(gate({ ...job, url: "new-pr" })).toBeNull();
});
