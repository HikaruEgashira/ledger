import { beforeEach, describe, expect, it } from "bun:test";
import { homedir } from "node:os";
import { clearQuotaCache, judge, keychainService, pickAccount, QUOTA_TTL_MS, type Usage } from "./quota.ts";

const U = (seven: number, five: number | null = null): Usage => ({
  seven_day: { utilization: seven, resets_at: "2026-12-06T00:00:00Z" },
  five_hour: five === null ? null : { utilization: five, resets_at: "2026-11-29T10:00:00Z" },
});

beforeEach(clearQuotaCache);

describe("quota", () => {
  it("blocks any window at 95% until its reset", () => {
    expect(judge(U(94.9, 10)).ok).toBe(true);
    const v = judge(U(95, 10));
    expect(v).toMatchObject({ ok: false, until: Date.parse("2026-12-06T00:00:00Z") });
    expect(judge(U(1, 99)).reason).toContain("five_hour");
  });
  it("skips accounts over the threshold and stops when none is left", () => {
    const usage: Record<string, Usage> = { a: U(96), b: U(10) };
    const fetch = (a: { name: string }) => usage[a.name]!;
    expect(pickAccount([{ name: "a" }, { name: "b" }], 0, fetch).account?.name).toBe("b");
    usage.b = U(99);
    expect(pickAccount([{ name: "a" }, { name: "b" }], QUOTA_TTL_MS + 1, fetch)).toMatchObject({ account: null, until: Date.parse("2026-12-06T00:00:00Z") });
  });
  it("treats unreadable usage as usable and caches reads", () => {
    let calls = 0;
    const fetch = () => (calls++, null);
    expect(pickAccount([{ name: "a" }, { name: "b" }], 0, fetch).account?.name).toBe("a");
    pickAccount([{ name: "a" }, { name: "b" }], 1, fetch);
    expect(calls).toBe(1);
  });
  it("skips the usage check without a fallback account", () => {
    let calls = 0;
    expect(pickAccount([{ name: "a" }], 0, () => (calls++, U(99))).account?.name).toBe("a");
    expect(calls).toBe(0);
  });
  it("reads a config_dir login from its own keychain item", () => {
    expect(keychainService()).toBe("Claude Code-credentials");
    expect(keychainService("~/x")).toBe(keychainService(`${homedir()}/x`));
    expect(keychainService("/x")).toMatch(/^Claude Code-credentials-[0-9a-f]{8}$/);
  });
});
