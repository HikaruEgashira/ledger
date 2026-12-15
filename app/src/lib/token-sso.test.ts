import { describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as store from "./store.ts";
import { applySso, probeApps, revokedApps, ssoApps } from "./token-sso.ts";

const NOW = Date.parse("2026-12-10T08:00:00Z");
const path = () => join(mkdtempSync(join(tmpdir(), "sso-")), "rate-limit.json");

describe("token SSO probe", () => {
  it("probes the read app and the write app by default", () => {
    expect(ssoApps({ ghtkn_read_app: "o/read" }, "o")).toEqual(["o/read", "o/write"]);
    expect(ssoApps({ sso_check_apps: ["o/x"] }, "o")).toEqual(["o/x"]);
  });
  it("counts only a SAML refusal as revoked", async () => {
    const out: Record<string, string> = { "o/read": "HTTP/2.0 200 OK", "o/write": "HTTP/2.0 403 Forbidden\n{\"message\":\"Resource protected by organization SAML enforcement.\"}", "o/net": "dial tcp: timeout" };
    const r = await revokedApps(["o/read", "o/write", "o/net"], "o", async (_c, env) => ({ code: 0, out: out[env.GHTKN_APP!] }));
    expect(r).toEqual(["o/write"]);
    expect(await probeApps(["o/read", "o/net"], "o", async (_c, env) => ({ code: 0, out: out[env.GHTKN_APP!] })))
      .toEqual({ revoked: [], unavailable: ["o/net"] });
  });
  it("pauses while revoked and clears only its own pause", () => {
    const p = path();
    expect(applySso(p, ["o/write"], NOW)).toBe("paused");
    expect(store.readJson<any>(p, {}).reason).toBe("token_sso_revoked:o/write");
    expect(applySso(p, ["o/write"], NOW + 1)).toBeNull();
    expect(applySso(p, [], NOW + 2)).toBe("resumed");
    expect(store.readJson<any>(p, {})).toEqual({});
    store.writeJson(p, { until: new Date(NOW + 3_600_000).toISOString(), reason: "rate" });
    expect(applySso(p, [], NOW)).toBeNull();
    expect(applySso(p, ["o/read"], NOW)).toBeNull();
    expect(store.readJson<any>(p, {}).reason).toBe("rate");
    store.writeJson(p, { until: new Date(NOW + 60_000).toISOString(), reason: "provider_rate_limit" });
    expect(applySso(p, ["o/read"], NOW)).toBeNull();
    expect(store.readJson<any>(p, {}).reason).toBe("provider_rate_limit");
    store.writeJson(p, { until: new Date(NOW + 60_000).toISOString(), reason: "write_token_saml_revoked" });
    expect(applySso(p, [], NOW)).toBe("resumed");
  });
});
