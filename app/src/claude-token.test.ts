import { describe, expect, it } from "bun:test";
import { judge, message, storedAt } from "./claude-token.ts";
import { authed } from "./lib/worker.ts";

const attrs = (d: string) => `keychain: "x"\nattributes:\n    "mdat"<timedate>=0x3230  "${d}\\000"\n`;

describe("claude-token", () => {
  it("reads when the token was stored and warns a month before a year", () => {
    expect(storedAt(attrs("20261203122312Z"))).toBe(Date.UTC(2026, 11, 3, 12, 23, 12));
    expect(judge(null).status).toBe("missing");
    expect(judge(attrs("20261203000000Z"), Date.UTC(2027, 0, 1)).status).toBe("ok");
    expect(judge(attrs("20261203000000Z"), Date.UTC(2027, 10, 10)).status).toBe("expiring");
  });
  it("tells the human the two commands", () => {
    const b = message({ status: "missing" }).body;
    expect(b).toContain("claude setup-token");
    expect(b).toContain('security add-generic-password -U -s ledger-claude-oauth -a "$USER" -w');
  });
  it("wraps every claude launch once", () => {
    const w = authed(["claude", "-p", "x"], "/r");
    expect(w).toEqual(["/bin/sh", "/r/scripts/claude-auth.sh", "claude", "-p", "x"]);
    expect(authed(w, "/r")).toEqual(w);
  });
});
