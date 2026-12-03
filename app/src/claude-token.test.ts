import { describe, expect, it } from "bun:test";
import { inspect, judge, message } from "./claude-token.ts";
import { authed } from "./lib/worker.ts";

describe("claude-token", () => {
  it("sees the token line and its issue date in env.age, and warns a month before a year", () => {
    expect(inspect(null)).toEqual({ present: false });
    expect(inspect("FOO=1\n").present).toBe(false);
    const t = inspect("FOO=1\nCLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-x\nCLAUDE_CODE_OAUTH_TOKEN_ISSUED_AT=2026-12-03\n");
    expect(t).toEqual({ present: true, issued: Date.UTC(2026, 11, 3) });
    expect(judge({ present: false }).status).toBe("missing");
    expect(judge(t, Date.UTC(2027, 0, 1)).status).toBe("ok");
    expect(judge(t, Date.UTC(2027, 10, 10)).status).toBe("expiring");
  });
  it("tells the human the one command", () => {
    expect(message({ status: "missing" }).body).toContain("scripts/set-claude-token.sh");
  });
  it("wraps every claude launch once", () => {
    const w = authed(["claude", "-p", "x"], "/r");
    expect(w).toEqual(["/bin/sh", "/r/scripts/claude-auth.sh", "claude", "-p", "x"]);
    expect(authed(w, "/r")).toEqual(w);
  });
});
