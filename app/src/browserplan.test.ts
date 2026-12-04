import { describe, expect, test } from "bun:test";
import { cloudflareLogin, evidenceComment, parsePlan, riskyStep, verifyPlan } from "./browserplan.ts";

const block = (o: unknown) => `Request\n\n## Browser handoff\n\n\`\`\`browser-steps\n${JSON.stringify(o)}\n\`\`\`\n`;
const good = { goal: "read the App webhook events", start: "https://github.com/settings/apps/x/permissions", steps: [{ op: "read" }, { op: "expect", text: "Subscribe to events" }], verify: { api: "/apps/x", jq: ".events|join(\",\")", expect: "push" } };

describe("browserplan", () => {
  test("parses the structured hand-off", () => {
    const { plan, missing } = parsePlan(block(good));
    expect(missing).toEqual([]);
    expect(plan!.start).toBe(good.start);
    expect(plan!.verify!.api).toBe("apps/x");
    expect(plan!.steps.length).toBe(2);
  });
  test("names what is missing instead of guessing", () => {
    expect(parsePlan("no block").missing[0]).toContain("browser-steps");
    expect(parsePlan("```browser-steps\n{oops\n```").missing[0]).toContain("valid JSON");
    const m = parsePlan(block({ start: "http://x", steps: [{ op: "type" }] })).missing;
    expect(m).toContain("goal");
    expect(m).toContain("start (https URL)");
    expect(m.some((x) => x.startsWith("steps[0]"))).toBe(true);
    expect(m.some((x) => x.startsWith("verify"))).toBe(true);
    expect(parsePlan(block({ ...good, verify: { api: "https://evil/x", expect: "a" } })).missing).toContain("verify.api (a GitHub REST path)");
  });
  test("risky clicks need a named approval", () => {
    expect(riskyStep({ op: "click", text: "Delete GitHub App" })).toBe(true);
    expect(riskyStep({ op: "click", text: "Delete GitHub App" }, ["Delete GitHub App"])).toBe(false);
    expect(riskyStep({ op: "click", text: "Save changes" })).toBe(false);
    expect(riskyStep({ op: "read" })).toBe(false);
  });
  test("verification is a GET and checks the expected text", () => {
    const calls: string[][] = [];
    const run = ((a: string[]) => (calls.push(a), { code: 0, stdout: "push,issues\n", stderr: "", timedOut: false })) as any;
    expect(verifyPlan({ api: "apps/x", jq: ".events", expect: "push" }, run).ok).toBe(true);
    expect(calls[0]).toEqual(["gh", "api", "-X", "GET", "apps/x", "--jq", ".events"]);
    expect(verifyPlan({ api: "apps/x", expect: "release" }, run).ok).toBe(false);
    const bad = (() => ({ code: 1, stdout: "push", stderr: "404", timedOut: false })) as any;
    expect(verifyPlan({ api: "apps/x", expect: "push" }, bad).ok).toBe(false);
  });
  test("evidence carries the API output and the human's share of the time", () => {
    const c = evidenceComment({ plan: parsePlan(block(good)).plan!, finalUrl: good.start, pageExcerpt: "Subscribe to events", verify: { ok: true, output: "push" }, humanSec: 12, totalSec: 40 });
    expect(c).toContain("<!-- ledger-browser-done -->");
    expect(c).toContain("うち人の番 12 秒");
    expect(c).toContain("`push` が含まれる");
  });
  test("Cloudflare login pages are recognized", () => {
    expect(cloudflareLogin("https://dash.cloudflare.com/login")).toBe(true);
    expect(cloudflareLogin("https://example-org.cloudflareaccess.com/cdn-cgi/access/login")).toBe(true);
    expect(cloudflareLogin("https://github.com/login")).toBe(false);
  });
});
