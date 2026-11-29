import { beforeEach, describe, expect, it } from "bun:test";
import { accountArgv, clearQuotaCache, cswapUsage, judge, pickAccount, QUOTA_TTL_MS, type Usage } from "./quota.ts";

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
    expect(pickAccount([{ name: "a" }], 0, fetch).account?.name).toBe("a");
    pickAccount([{ name: "a" }], 1, fetch);
    expect(calls).toBe(1);
  });
});

describe("pools", () => {
  it("rotates across usable pools and skips one at the threshold", () => {
    const usage: Record<string, Usage> = { a: U(10), b: U(50) };
    const fetch = (a: { name: string }) => usage[a.name]!;
    const acc = [{ name: "a" }, { name: "b" }];
    expect([0, 1, 2, 3].map((i) => pickAccount(acc, i, fetch).account?.name)).toEqual(["a", "b", "a", "b"]);
    clearQuotaCache();
    usage.b = U(100);
    expect([0, 1].map((i) => pickAccount(acc, i, fetch).account?.name)).toEqual(["a", "a"]);
  });
  it("reads claude-swap usage", () => {
    const list = { accounts: [{ number: 2, usage: { fiveHour: { pct: 0 }, sevenDay: { pct: 100, resetsAt: "2026-12-01T13:00:00Z" }, scoped: [{ name: "Fable", pct: 3 }] } }] };
    const u = cswapUsage(list, 2)!;
    expect(judge(u)).toMatchObject({ ok: false, until: Date.parse("2026-12-01T13:00:00Z") });
    expect(u.seven_day_fable?.utilization).toBe(3);
    expect(cswapUsage(list, 1)).toBeNull();
  });
  it("runs a cswap account through cswap run with the wrapper on PATH", () => {
    const r = accountArgv(["/usr/bin/env", "LANG=C", "/w/bin/claude", "-p", "x"], { name: "1", cswap: 1 });
    expect(r.argv.slice(0, 2)).toEqual(["/usr/bin/env", "LANG=C"]);
    expect(r.argv.slice(3)).toEqual(["run", "1", "--", "-p", "x"]);
    expect(r.path).toBe("/w/bin");
    expect(accountArgv(["claude"], { name: "d" }).argv).toEqual(["claude"]);
  });
});
