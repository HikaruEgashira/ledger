import { describe, expect, test } from "bun:test";
import { judgeAuth, results, step } from "./auth-watch.ts";

const line = (error: boolean, result = "") => JSON.stringify({ type: "result", is_error: error, result });
const AUTH = "Failed to authenticate: OAuth session expired and could not be refreshed";

describe("judgeAuth", () => {
  test("three auth failures in a row are expired", () => {
    expect(judgeAuth(results([line(false), line(true, AUTH), line(true, AUTH), line(true, AUTH)].join("\n"))).status).toBe("expired");
  });
  test("fewer, or other errors, are unknown", () => {
    expect(judgeAuth(results([line(true, AUTH), line(true, AUTH)].join("\n"))).status).toBe("unknown");
    expect(judgeAuth(results([line(true, AUTH), line(true, "rate limited"), line(true, AUTH)].join("\n"))).status).toBe("unknown");
  });
  test("the newest success is ok; model turns are ignored", () => {
    expect(judgeAuth(results([line(true, AUTH), line(true, AUTH), line(true, AUTH), '{"type":"assistant"}', line(false)].join("\n"))).status).toBe("ok");
  });
});

describe("step", () => {
  const T0 = "2026-01-01T00:00:00Z", T1 = "2026-01-01T01:00:00Z";
  test("alerts once when it expires", () => {
    const a = step({ expired_since: null }, { status: "expired", reason: AUTH }, T0);
    expect(a).toMatchObject({ alert: true, dm: false, state: { expired_since: T0 } });
    expect(step(a.state, { status: "expired", reason: AUTH }, T1)).toMatchObject({ alert: false, state: { expired_since: T0 } });
  });
  test("recovery asks for a DM of the outage, retried until sent", () => {
    const r = step({ expired_since: T0 }, { status: "ok" }, T1);
    expect(r).toMatchObject({ dm: true, state: { expired_since: null, report: { from: T0, to: T1 } } });
    expect(step(r.state, { status: "ok" }, T1).dm).toBe(true);
    expect(step({ expired_since: null }, { status: "ok" }, T1).dm).toBe(false);
  });
});
