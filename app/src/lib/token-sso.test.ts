import { describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as store from "./store.ts";
import { applySso, nextProbeMs, probeApps, revokedApps, SSO_CHECK_MS, SSO_RETRY_MS, ssoApps } from "./token-sso.ts";

const NOW = Date.parse("2026-12-10T08:00:00Z");
const path = () => join(mkdtempSync(join(tmpdir(), "sso-")), "poller_rate_limit");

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
      .toEqual({ revoked: [], unavailable: ["o/net"], unreachable: ["o/net"] });
  });
  it("probes again soon only when the network alone holds the workers", async () => {
    const wait = async (code: number, out: string, limitsUnknown = false) =>
      nextProbeMs(await probeApps(["o/read"], "o", async () => ({ code, out })), limitsUnknown);
    const ok = "HTTP/2.0 200 OK";
    expect(await wait(1, "error connecting to api.github.com")).toBe(SSO_RETRY_MS);
    expect(await wait(1, "net/http: TLS handshake timeout", true)).toBe(SSO_RETRY_MS);
    expect(await wait(143, "")).toBe(SSO_RETRY_MS);
    expect(await wait(0, ok, true)).toBe(SSO_RETRY_MS);
    expect(await wait(0, ok)).toBe(SSO_CHECK_MS);
    expect(await wait(1, "ghtkn agent is locked", true)).toBe(SSO_CHECK_MS);
    expect(await wait(1, "dial unix agent.sock: connect: connection refused", true)).toBe(SSO_CHECK_MS);
    expect(await wait(1, "Resource protected by organization SAML enforcement", true)).toBe(SSO_CHECK_MS);
    const mixed = await probeApps(["o/read", "o/write"], "o", async (_c, env) =>
      ({ code: 1, out: env.GHTKN_APP === "o/read" ? "dial tcp: timeout" : "ghtkn agent is locked" }));
    expect(nextProbeMs(mixed, true)).toBe(SSO_CHECK_MS);
  });
  it("pauses while revoked and clears only its own pause", () => {
    const p = path();
    expect(applySso(p, ["o/write"], NOW)).toBe("paused");
    expect(store.doc<any>(p, {}).reason).toBe("token_sso_revoked:o/write");
    expect(applySso(p, ["o/write"], NOW + 1)).toBeNull();
    expect(applySso(p, [], NOW + 2)).toBe("resumed");
    expect(store.doc<any>(p, {})).toEqual({});
    store.setDoc(p, { until: new Date(NOW + 3_600_000).toISOString(), reason: "rate" });
    expect(applySso(p, [], NOW)).toBeNull();
    expect(applySso(p, ["o/read"], NOW)).toBeNull();
    expect(store.doc<any>(p, {}).reason).toBe("rate");
    store.setDoc(p, { until: new Date(NOW + 60_000).toISOString(), reason: "provider_rate_limit" });
    expect(applySso(p, ["o/read"], NOW)).toBeNull();
    expect(store.doc<any>(p, {}).reason).toBe("provider_rate_limit");
    store.setDoc(p, { until: new Date(NOW + 60_000).toISOString(), reason: "write_token_saml_revoked" });
    expect(applySso(p, [], NOW)).toBe("resumed");
  });
});
