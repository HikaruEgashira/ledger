import { describe, expect, test } from "bun:test";
import { judge, results } from "./worker-health.ts";

const line = (error: boolean, result = "") => JSON.stringify({ type: "result", is_error: error, result });
const rs = (...ls: string[]) => results(ls.join("\n"));
const T0 = "2026-01-01T00:00:00Z", T1 = "2026-01-01T01:00:00Z";

describe("judge", () => {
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
});
