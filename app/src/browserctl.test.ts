import { describe, expect, test } from "bun:test";
import { allowedUrl, hosts, owners, APPROVED, assertTask, bodyKey, tickPlan, authChallenge, awaitApproval, closeHumanTurn, collect, mobileCode, mobileDispatchArgs, mobileReason, pickMobile } from "./browserctl.ts";
import { readTasks, writeTasks } from "./tasks.ts";

describe("browserctl", () => {
  test("only https on allowed hosts", () => {
    expect(allowedUrl("https://github.com/organizations/example-org/settings/apps")).toBe(true);
    expect(allowedUrl("https://dash.cloudflare.com/")).toBe(true);
    expect(allowedUrl("http://github.com/")).toBe(false);
    expect(allowedUrl("https://github.com.evil.example/")).toBe(false);
    expect(allowedUrl("not a url")).toBe(false);
    expect(allowedUrl("https://app.example.com/", hosts({}))).toBe(false);
    expect(allowedUrl("https://app.example.com/", hosts({ browser_host_domains: ["example.com"] }))).toBe(true);
    expect(allowedUrl("https://example.com.evil.test/", hosts({ browser_host_domains: ["example.com"] }))).toBe(false);
    expect(owners({ org: "o" })).toEqual(["o"]);
    expect(owners({ org: "o", browser_owners: ["a", "b"] })).toEqual(["a", "b"]);
  });
  test("credential steps are the human's", () => {
    expect(authChallenge({ url: "https://github.com/sessions/sudo", text: "", credInput: false })).toContain("auth url");
    expect(authChallenge({ url: "https://github.com/settings/apps/x", text: "Confirm access", credInput: false })).toBe("auth prompt on page");
    expect(authChallenge({ url: "https://dash.cloudflare.com/", text: "", credInput: true })).toBe("password field");
    expect(authChallenge({ url: "https://github.com/settings/apps/x", text: "General", credInput: false })).toBeNull();
  });
  test("drives only live browser tasks on the ledger", () => {
    const row = (o: any) => ({ id: "browser:example-org/x#1", source: "browser", ball: "mine", ...o });
    expect(() => assertTask("browser:example-org/x#1", [] as any)).toThrow("not on the ledger");
    expect(() => assertTask("browser:example-org/x#1", [row({ source: "slack" })] as any)).toThrow("not a browser task");
    expect(() => assertTask("browser:example-org/x#1", [row({ ball: "done" })] as any)).toThrow("done");
    expect(assertTask("browser:example-org/x#1", [row({})] as any).id).toBe("browser:example-org/x#1");
  });
  test("collect is one search call for the label", () => {
    const calls: string[][] = [];
    const out = collect(((a: string[]) => {
      calls.push(a);
      return { code: 0, stdout: JSON.stringify([{ html_url: "https://github.com/example-org/x/issues/1", title: "t", user: { login: "u" }, updated_at: "2026-12-01T00:00:00Z", body: "b" }]), stderr: "", timedOut: false };
    }) as any, ["example-org"]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.join(" ")).toContain("org:example-org");
    expect(calls[0]!.join(" ")).toContain("label:factory:needs-browser");
    expect(out[0]).toMatchObject({ source: "browser", ball: "mine", url: "https://github.com/example-org/x/issues/1" });
  });
});

describe("GitHub Mobile", () => {
  const sudo = [
    { text: "Use passkey", action: "click:webauthn-get#prompt" },
    { text: "Use GitHub Mobile", action: "click:sudo-credential-options#showGitHubMobile" },
    { text: "Use your authenticator app", action: "click:sudo-credential-options#showTotpApp" },
    { text: "Use your password", action: "click:sudo-credential-options#showPassword" },
  ];
  test("chooses GitHub Mobile, never passkey or other methods", () => {
    expect(pickMobile(sudo)).toBe(1);
    expect(pickMobile([sudo[0]!, sudo[2]!, sudo[3]!])).toBe(-1);
    expect(pickMobile([{ text: "Use GitHub Mobile passkey" }])).toBe(-1);
    expect(pickMobile([{ text: "GitHub Mobile", href: "/sessions/two-factor/mobile" }])).toBe(0);
    expect(pickMobile([{ text: "Use GitHub Mobile", href: "/sessions/two-factor/webauthn" }])).toBe(-1);
  });
  test("the number goes into the notice", () => {
    const text = "Confirm access\nGitHub Mobile\nCreating a verification request\n 42 \nEnter the digits shown above";
    expect(mobileCode(text)).toBe("42");
    expect(mobileCode("Signed in as @x\n2026 GitHub")).toBeNull();
    const notes: (string | null)[] = [];
    const seen = (challenge: string | null, t = text) => ({ url: "https://github.com/x", challenge, text: t });
    return awaitApproval({ first: seen("auth"), timeoutMs: 10, sleep: async () => {}, poll: async () => seen(null), notify: (c) => notes.push(c), resume: () => {} }).then(() => {
      expect(notes).toEqual(["42"]);
      expect(mobileReason("42", "https://github.com/x")).toContain("GitHub Mobile で承認してください（番号 42）");
    });
  });
  test("approval continues without waiting for the human; timeout stays the human's", async () => {
    let t = 0;
    const clock = { now: () => t, sleep: async (ms: number) => void (t += ms) };
    const seen = (challenge: string | null, code = "42") => ({ url: "https://github.com/x", challenge, text: `Confirm access\n${code}` });
    const polls = [seen("auth"), seen("auth", "17"), seen(null)];
    const notes: (string | null)[] = [];
    let resumed = 0;
    const ok = await awaitApproval({ ...clock, first: seen("auth"), timeoutMs: 60_000, everyMs: 1000, poll: async () => polls.shift()!, notify: (c) => notes.push(c), resume: () => resumed++ });
    expect(ok.approved).toBe(true);
    expect(resumed).toBe(1);
    expect(notes).toEqual(["42", "17"]);
    resumed = 0;
    const late = await awaitApproval({ ...clock, first: seen("auth"), timeoutMs: 5000, everyMs: 1000, poll: async () => seen("auth"), notify: () => {}, resume: () => resumed++ });
    expect(late.approved).toBe(false);
    const gone = await awaitApproval({ ...clock, first: seen("auth"), timeoutMs: 60_000, everyMs: 1000, poll: async () => ({ ...seen("auth"), text: "Verification request timed out.\nRetry" }), notify: () => {}, resume: () => resumed++ });
    expect(gone).toMatchObject({ approved: false, expired: true });
    // Within the timeout an expired request is re-sent, the new number announced, and approval still continues.
    const notes2: (string | null)[] = [];
    const seq = [{ ...seen("auth"), text: "Verification request timed out.\nRetry" }, seen(null)];
    const back = await awaitApproval({ ...clock, first: seen("auth"), timeoutMs: 60_000, everyMs: 1000, poll: async () => seq.shift()!, retry: async () => seen("auth", "88"), notify: (c) => notes2.push(c), resume: () => resumed++ });
    expect(back.approved).toBe(true);
    expect(notes2).toEqual(["42", "88"]);
    expect(resumed).toBe(1);
  });
});

describe("the agent closes the human's turn", () => {
  test("while waiting the ledger shows the number and no options", () => {
    const a = mobileDispatchArgs("browser:example-org/x#1", "42", "https://github.com/x");
    expect(a).not.toContain("--option");
    expect(a.join(" ")).toContain("GitHub Mobile で承認してください（番号 42）");
  });
  test("approval is answered 認証した by the agent, and the ball comes back", () => {
    const { mkdtempSync } = require("node:fs");
    const dir = mkdtempSync(`${process.env.TMPDIR ?? "/tmp"}/browser-`);
    const ledger = `${dir}/tasks.jsonl`;
    const id = "browser:example-org/x#1";
    writeTasks(ledger, [{ id, source: "browser", axis: "review", url: "https://github.com/example-org/x/issues/1", title: "t", ball: "human", question: "GitHub Mobile で承認してください（番号 42）", options: [] } as any]);
    const calls: string[][] = [];
    closeHumanTurn(id, ledger, ((c: string[]) => (calls.push(c), { code: 0, stdout: "", stderr: "", timedOut: false })) as any);
    expect(readTasks(ledger)[0]!.answer).toMatchObject({ choice: APPROVED, by: "auto" });
    expect(calls[0]!.join(" ")).toContain(`record ${id} --ball mine`);
  });
});

describe("tick", () => {
  const row = (id: string, o: any = {}) => ({ id, source: "browser", ball: "mine", ...o }) as any;
  test("runs labeled mine rows, settles unlabeled ones, skips other sources and done", () => {
    const rows = [row("browser:o/r#1"), row("browser:o/r#2"), row("browser:o/r#3", { ball: "done" }), row("slack:x", { source: "slack" })];
    expect(tickPlan(rows, [{ id: "browser:o/r#1", body: "b" }], {})).toEqual([
      { id: "browser:o/r#1", act: "run" },
      { id: "browser:o/r#2", act: "settle" },
    ]);
  });
  test("a failed run waits for the body to change, not for its own comment", () => {
    const runs = { "browser:o/r#1": { body: bodyKey("b"), code: 1, at: "" } };
    expect(tickPlan([row("browser:o/r#1")], [{ id: "browser:o/r#1", body: "b" }], runs)).toEqual([]);
    expect(tickPlan([row("browser:o/r#1")], [{ id: "browser:o/r#1", body: "b2" }], runs)).toEqual([{ id: "browser:o/r#1", act: "run" }]);
  });
  test("the human's answer resumes or stops; an open question waits", () => {
    const ask = (choice?: string) => row("browser:o/r#1", { ball: "human", question: "q", ...(choice ? { answer: { choice, at: "", by: "human" } } : {}) });
    const open = [{ id: "browser:o/r#1", body: "b" }];
    expect(tickPlan([ask()], open, {})).toEqual([]);
    expect(tickPlan([ask("認証した（推奨）")], open, {})).toEqual([{ id: "browser:o/r#1", act: "run" }]);
    expect(tickPlan([ask("ログインした（推奨）")], open, {})).toEqual([{ id: "browser:o/r#1", act: "relaunch-run" }]);
    expect(tickPlan([ask("実行しない（推奨）")], open, {})).toEqual([{ id: "browser:o/r#1", act: "stop" }]);
  });
});
