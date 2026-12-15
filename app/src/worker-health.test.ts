import { describe, expect, test } from "bun:test";
import { healthTick, judge, results } from "./worker-health.ts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const line = (error: boolean, result = "") => JSON.stringify({ type: "result", is_error: error, result });
const rs = (...ls: string[]) => results(ls.join("\n"));
const T0 = "2026-01-01T00:00:00Z", T1 = "2026-01-01T01:00:00Z";

describe("judge", () => {
  test("links redacted alert and recovery to results, ignoring malformed success", () => {
    const root = mkdtempSync(join(tmpdir(), "worker-health-"));
    try {
      const directory = join(root, "logs/review-poller");
      mkdirSync(directory, { recursive: true });
      const log = join(directory, "worker.log");
      writeFileSync(log, [line(true), line(true), line(true, "private"), '{"type":"result"}'].join("\n"));
      const alert = healthTick(root, T0).transition;
      expect(alert?.results).toHaveLength(3);
      expect(JSON.stringify(alert)).not.toContain("private");
      expect(healthTick(root, T1).transition).toBeNull();
      writeFileSync(log, line(false));
      expect(healthTick(root, T1).transition).toMatchObject({ event: "WORKER_RECOVERED", since: T0, at: T1 });
    } finally { rmSync(root, { recursive: true }); }
  });
  test("FAIL_STREAK failures in a row flag the worker, keeping the first time", () => {
    const a = judge({ failing_since: null }, rs(line(false), line(true, "x"), line(true, "y"), line(true, "z")), T0);
    expect(a).toEqual({ failing_since: T0, reason: "z" });
    expect(judge(a, rs(line(true), line(true), line(true, "w")), T1).failing_since).toBe(T0);
  });
  test("fewer failures keep the previous state", () => {
    expect(judge({ failing_since: null }, rs(line(true), line(true)), T0)).toEqual({ failing_since: null });
  });
  test("the newest success clears it; model turns are ignored", () => {
    expect(judge({ failing_since: T0 }, rs(line(true), '{"type":"assistant"}', line(false)), T1)).toEqual({ failing_since: null });
  });
  test("reads Codex completed and failed turns", () => {
    expect(rs('{"type":"turn.completed"}', '{"type":"turn.failed","error":{"message":"quota"}}', '{"type":"error","message":"bad"}').map(({ error, text }) => ({ error, text })))
      .toEqual([{ error: false, text: "" }, { error: true, text: "quota" }, { error: true, text: "bad" }]);
  });
});
