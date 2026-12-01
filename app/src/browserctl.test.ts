import { describe, expect, test } from "bun:test";
import { allowedUrl, assertTask, authChallenge, collect } from "./browserctl.ts";

describe("browserctl", () => {
  test("only https on allowed hosts", () => {
    expect(allowedUrl("https://github.com/organizations/gh-intel/settings/apps")).toBe(true);
    expect(allowedUrl("https://evi.gh-intel.com/")).toBe(true);
    expect(allowedUrl("http://github.com/")).toBe(false);
    expect(allowedUrl("https://github.com.evil.example/")).toBe(false);
    expect(allowedUrl("not a url")).toBe(false);
  });
  test("credential steps are the human's", () => {
    expect(authChallenge({ url: "https://github.com/sessions/sudo", text: "", credInput: false })).toContain("auth url");
    expect(authChallenge({ url: "https://github.com/settings/apps/x", text: "Confirm access", credInput: false })).toBe("auth prompt on page");
    expect(authChallenge({ url: "https://dash.cloudflare.com/", text: "", credInput: true })).toBe("password field");
    expect(authChallenge({ url: "https://github.com/settings/apps/x", text: "General", credInput: false })).toBeNull();
  });
  test("drives only live browser tasks on the ledger", () => {
    const row = (o: any) => ({ id: "browser:gh-intel/x#1", source: "browser", ball: "mine", ...o });
    expect(() => assertTask("browser:gh-intel/x#1", [] as any)).toThrow("not on the ledger");
    expect(() => assertTask("browser:gh-intel/x#1", [row({ source: "slack" })] as any)).toThrow("not a browser task");
    expect(() => assertTask("browser:gh-intel/x#1", [row({ ball: "done" })] as any)).toThrow("done");
    expect(assertTask("browser:gh-intel/x#1", [row({})] as any).id).toBe("browser:gh-intel/x#1");
  });
  test("collect is one search call for the label", () => {
    const calls: string[][] = [];
    const out = collect(((a: string[]) => {
      calls.push(a);
      return { code: 0, stdout: JSON.stringify([{ html_url: "https://github.com/gh-intel/x/issues/1", title: "t", user: { login: "u" }, updated_at: "2026-12-01T00:00:00Z", body: "b" }]), stderr: "", timedOut: false };
    }) as any);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.join(" ")).toContain("label:factory:needs-browser");
    expect(out[0]).toMatchObject({ source: "browser", ball: "mine", url: "https://github.com/gh-intel/x/issues/1" });
  });
});
