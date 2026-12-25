import { describe, expect, it } from "bun:test";
import { runGate, runPolicy, runUsage, type RunRecord } from "./run-budget.ts";

const NOW = Date.parse("2026-12-09T12:00:00Z");
const ago = (m: number) => new Date(NOW - m * 60_000).toISOString();
const policy = runPolicy({});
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
  it("does not debounce a review on the judge run that just admitted it", () => {
    const judged: RunRecord[] = [{ ...start(3), kind: "judge" }, { event: "exit", at: ago(1), url: "u", kind: "judge", exit_code: 0 }];
    expect(runGate(judged, policy, NOW)(job)).toBeNull();
    expect(runGate(judged, policy, NOW)({ ...job, kind: "judge" })).toBe("debounce");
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
  it("doubles the unchanged hold for each further start on the same inputs, and resets when they move", () => {
    const seen = (m: number, updated = job.updated): RunRecord => ({ ...start(m), updated });
    const exit = (m: number): RunRecord => ({ event: "exit", at: ago(m), url: "u", exit_code: 0 });
    const loose = { ...policy, burstRunsPerUrl: 99 };
    expect(runGate([seen(200), seen(100), exit(90)], loose, NOW)(job)).toBe("unchanged");
    expect(runGate([seen(200), seen(130), exit(121)], loose, NOW)(job)).toBeNull();
    expect(runGate([seen(400), seen(300), seen(200), exit(190)], loose, NOW)(job)).toBe("unchanged");
    expect(runGate([seen(200, "t|ci:failure:x"), seen(100), exit(90)], loose, NOW)(job)).toBeNull();
  });
  it("keeps the unchanged hold when the last start on the same inputs never recorded an exit", () => {
    const seen = (m: number): RunRecord => ({ ...start(m), updated: job.updated });
    const exit = (m: number, code = 0): RunRecord => ({ event: "exit", at: ago(m), url: "u", exit_code: code });
    const loose = { ...policy, burstRunsPerUrl: 99 };
    expect(runGate([seen(300), exit(290), seen(100)], loose, NOW)(job)).toBe("unchanged");
    expect(runGate([seen(300), exit(290, 1), seen(100)], loose, NOW)(job)).toBeNull();
  });
  it("locks a URL after a burst of starts within the window, and frees it as they age out", () => {
    expect(runGate([1, 2, 3].map((i) => start(60 * i, `h${i + 1}`)), policy, NOW)(job)).toBe("burst_cap");
    expect(runGate([1, 2, 5].map((i) => start(60 * i, `h${i + 1}`)), policy, NOW)(job)).toBeNull();
  });
  it("leaves a start that the pre-check settled without a worker out of the burst", () => {
    const run = (m: number, id: string, exit: Partial<RunRecord>): RunRecord[] => [
      { ...start(m, id), session_id: id }, { event: "exit", at: ago(m - 1), url: "u", session_id: id, ...exit }];
    const worked = [...run(60, "h2", { exit_code: 1, turns: 1 }), ...run(120, "h3", { exit_code: 0, turns: 1 })];
    expect(runGate([...worked, ...run(180, "h4", { exit_code: 0 })], policy, NOW)(job)).toBeNull();
    expect(runGate([...worked, ...run(180, "h4", { exit_code: 1 })], policy, NOW)(job)).toBe("burst_cap");
    expect(runGate([...worked, ...run(180, "h4", { exit_code: 0, turns: 1 })], policy, NOW)(job)).toBe("burst_cap");
  });
  it("holds a review while CI is pending, up to the hold limit", () => {
    const gate = runGate([], policy, NOW);
    expect(gate({ ...job, updated: "t|ci:pending" })).toBe("ci_pending");
    expect(gate({ ...job, updated: "t|ci:pending", enqueued_at: ago(121) })).toBeNull();
    expect(gate({ ...job, kind: "authored", updated: "t|ci:pending" })).toBeNull();
  });
  it("starts a requested review on failure even with pending checks or pending in the name", () => {
    const gate = runGate([], policy, NOW);
    for (const ci of ["failure:lint,pending", "failure:pending-migrations", "failure:build|ci:pending"]) {
      expect(gate({ ...job, requested: true, trigger: "ask", updated: "t|ci:" + ci, enqueued_at: ago(119) })).toBeNull();
    }
    expect(gate({ ...job, updated: "t|ci:pending", enqueued_at: ago(120) })).toBeNull();
  });
  it("a new human event since the last start jumps the debounce and burst cap, never the CI hold", () => {
    const runs: RunRecord[] = [...[1, 2, 3, 4, 5, 6].map((i) => ({ ...start(60 * i), trigger: "a" })), { event: "exit", at: ago(1), url: "u", cost_usd: 99 }];
    const gate = runGate(runs, policy, NOW);
    expect(gate({ ...job, trigger: "a" })).toBe("burst_cap");
    expect(gate({ ...job, trigger: "b" })).toBeNull();
    expect(gate({ ...job, trigger: "b", updated: "t|ci:pending" })).toBe("ci_pending");
    expect(gate({ ...job, trigger: "b", updated: "t|ci:pending", enqueued_at: ago(121) })).toBeNull();
    expect(runGate(runs.slice(0, 6), policy, NOW)({ ...job, trigger: "a" })).toBe("burst_cap");
  });
  it("the first direct request after an unrequested run jumps a hold only once", () => {
    for (const kind of [undefined, "judge"]) {
      const previous = { ...start(2), kind };
      const exit: RunRecord = { event: "exit", at: ago(1), url: "u", kind };
      const request = { ...job, kind, requested: true, trigger: "user" };
      expect(runGate([previous, exit], policy, NOW)(request)).toBeNull();
      expect(runGate([{ ...previous, trigger: "user" }, exit], policy, NOW)(request)).toBe("debounce");
    }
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

