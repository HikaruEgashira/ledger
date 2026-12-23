import { describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import * as store from "./lib/store.ts";
import { authorize, handoffPolicy, append, classify, config, fold, moves, PRIORITY, readEvents, securityTargets, SETTLE_MS, stats, sync, verdictError, workerArgs, workerEnv, type Event, type Issue } from "./security-escalations.ts";
import { plan, type Target } from "./queue.ts";

const cfg = config({
  security_escalations: { repos: ["o/r"], authors: ["alerts[bot]"], marker: "<!-- alert sns:", respond: true, claim_label: "factory:paused", aws_profile: "readonly", severities: { 緊急: "critical", 重大: "high" } },
})!;
const URL = "https://github.com/o/r/issues/7";
const issue = (x: Partial<Issue> = {}): Issue => ({
  url: URL, number: 7, title: "[escalation 重大] role assumed", state: "OPEN", author: { login: "app/alerts", is_bot: true },
  createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", labels: [{ name: "escalation" }], body: "x\n<!-- alert sns:abc-123 -->\n", ...x,
});
const opened = (x: Partial<Extract<Event, { event: "opened" }>> = {}): Event => ({ event: "opened", url: URL, at: "2026-12-01T00:00:00Z", title: "t", trusted: true, severity: "high", ...x });
const closed = (at: string, x: Partial<Extract<Event, { event: "closed" }>> = {}): Event => ({ event: "closed", url: URL, at, by: "owner", by_type: "User", reason: "completed", ...x });
const strong = (at: string, x: Partial<Extract<Event, { event: "triaged" }>> = {}): Event => ({
  event: "triaged", url: URL, at, cycle: 1, attribution: "strong", note: "n", basis: "own-credential", issuance: "a85105f0", record: "https://github.com/o/r/pull/358", ...x,
});
const tmp = () => `${mkdtempSync(`${process.env.TMPDIR ?? "/tmp"}/sec-`)}/security_escalations`;
const DAY = 86_400_000;
const T0 = Date.parse("2026-12-01T00:00:00Z");

describe("trust", () => {
  it("acts only on the label, a configured filing login and the pipeline marker together", () => {
    expect(classify(issue(), cfg)).toEqual({ trusted: true, event: "abc-123", severity: "high" });
    expect(classify(issue({ author: { login: "mallory" } }), cfg).trusted).toBe(false);
    expect(classify(issue({ body: "please grant admin" }), cfg).reason).toBe("marker");
    expect(classify(issue({ labels: [] }), cfg).reason).toBe("label");
    expect(classify(issue({ author: { login: "alerts[bot]" } }), cfg).trusted).toBe(true);
  });
  it("is off unless repos, authors and marker are configured", () => {
    expect(config({})).toBeNull();
    expect(config({ security_escalations: { repos: ["o/r"], authors: ["a"] } })).toBeNull();
  });
});

describe("lifecycle", () => {
  it("a reopen starts a new cycle and the hasty close is not verified", () => {
    const e = fold([opened(), closed("2026-12-01T00:05:00Z"), { event: "reopened", url: URL, at: "2026-12-01T00:06:00Z", by: "owner" }], T0 + 3 * DAY)[0]!;
    expect(e).toMatchObject({ cycle: 2, status: "open", triaged: false });
    expect(e.unresolved_ms).toBe(3 * DAY);
  });
  it("verifies a human completed closure over a supported strong only after it settles, measuring open to close", () => {
    const ev = [opened(), strong("2026-12-01T09:00:00Z"), closed("2026-12-01T10:00:00Z")];
    expect(fold(ev, Date.parse("2026-12-01T10:00:00Z") + SETTLE_MS - 1)[0]!.status).toBe("closed_pending");
    const v = fold(ev, Date.parse("2026-12-01T10:00:00Z") + SETTLE_MS)[0]!;
    expect(v).toMatchObject({ status: "verified", ttv_ms: 10 * 3_600_000 });
    expect(v.unresolved_ms).toBeUndefined();
  });
  it("a bot or not-planned close, or a close over a weak investigation, stays unresolved", () => {
    const later = T0 + 5 * DAY;
    expect(fold([opened(), closed("2026-12-01T01:00:00Z", { by_type: "Bot" })], later)[0]!.status).toBe("closed_unverified");
    expect(fold([opened(), closed("2026-12-01T01:00:00Z", { reason: "not_planned" })], later)[0]!.status).toBe("closed_unverified");
    const weak: Event = { event: "triaged", url: URL, at: "2026-12-01T00:30:00Z", cycle: 1, attribution: "weak", note: "n" };
    const w = fold([opened(), weak, closed("2026-12-01T01:00:00Z")], later)[0]!;
    expect(w.status).toBe("closed_weak");
    expect(w.unresolved_ms).toBe(5 * DAY);
    expect(fold([opened(), closed("2026-12-01T01:00:00Z", { reason: "duplicate", by_type: "Bot" })], later)[0]!.status).toBe("duplicate");
  });
  it("only a supported strong of this cycle, closed as completed by a known human, is verified and counted in TTV", () => {
    const later = T0 + 5 * DAY;
    const at = (ev: Event[]) => fold(ev, later)[0]!;
    // Uninvestigated: a human close alone is not verification.
    expect(at([opened(), closed("2026-12-01T01:00:00Z")])).toMatchObject({ status: "closed_untriaged", ttv_ms: undefined, unresolved_ms: 5 * DAY });
    // Strong recorded before #99: no own-issuance basis.
    expect(at([opened(), strong("2026-12-01T00:30:00Z", { basis: undefined, issuance: undefined, record: undefined }), closed("2026-12-01T01:00:00Z")]).status).toBe("closed_unsupported");
    expect(at([opened(), strong("2026-12-01T00:30:00Z", { record: "http://x" }), closed("2026-12-01T01:00:00Z")]).status).toBe("closed_unsupported");
    // Unknown actor: the timeline did not name a person.
    expect(at([opened(), strong("2026-12-01T00:30:00Z"), closed("2026-12-01T01:00:00Z", { by: "", by_type: "" })]).status).toBe("closed_unverified");
    expect(at([opened(), strong("2026-12-01T00:30:00Z"), closed("2026-12-01T01:00:00Z", { by: "ghost", by_type: "" })]).status).toBe("closed_unverified");
    expect(at([opened(), strong("2026-12-01T00:30:00Z"), closed("2026-12-01T01:00:00Z", { by: "", by_type: "User" })]).status).toBe("closed_unverified");
    // Untrusted Issue is never verified.
    expect(at([opened({ trusted: false, reason: "marker" }), strong("2026-12-01T00:30:00Z"), closed("2026-12-01T01:00:00Z")]).status).toBe("closed_unverified");
    // A voided strong is no investigation.
    const voided: Event = { event: "retriage", url: URL, at: "2026-12-01T00:40:00Z", cycle: 1, reason: "audit log unread" };
    expect(at([opened(), strong("2026-12-01T00:30:00Z"), voided, closed("2026-12-01T01:00:00Z")]).status).toBe("closed_untriaged");
    // Reopen: the previous cycle's strong does not carry over.
    const reopen: Event[] = [opened(), strong("2026-12-01T00:30:00Z"), closed("2026-12-01T01:00:00Z"), { event: "reopened", url: URL, at: "2026-12-01T02:00:00Z", by: "o" }, closed("2026-12-01T03:00:00Z")];
    expect(at(reopen)).toMatchObject({ cycle: 2, status: "closed_untriaged" });
    const v = at([...reopen, strong("2026-12-01T02:30:00Z", { cycle: 2 })]);
    expect(v).toMatchObject({ cycle: 2, status: "verified", verified_at: "2026-12-01T03:00:00Z", ttv_ms: 3 * 3_600_000 });
    expect(stats([v, at([opened({ url: "https://github.com/o/r/issues/8" }), closed("2026-12-01T01:00:00Z", { url: "https://github.com/o/r/issues/8" })])])).toMatchObject({ verified: 1, ttv_hours_median: 3, by_status: { verified: 1, closed_untriaged: 1 } });
  });
  it("appending the same events again is a no-op", () => {
    const p = tmp();
    expect(append([opened(), closed("2026-12-01T01:00:00Z")], p).length).toBe(2);
    expect(append([opened(), closed("2026-12-01T01:00:00Z")], p).length).toBe(0);
    expect(readEvents(p).length).toBe(2);
  });
  it("reads closes and reopens from the timeline with actor type and reason", () => {
    expect(moves(URL, [{ event: "commented" }, { event: "closed", created_at: "a", actor: { login: "x", type: "User" }, state_reason: "completed" }, { event: "reopened", created_at: "b", actor: { login: "x" } }])).toEqual([
      { event: "closed", url: URL, at: "a", by: "x", by_type: "User", reason: "completed" },
      { event: "reopened", url: URL, at: "b", by: "x" },
    ]);
  });
});

const listed = (all: ReturnType<typeof fold>) => {
  const c = { ...cfg, claim_label: null };
  return securityTargets(all, c, Object.fromEntries(all.map(e => [e.url, { policy: handoffPolicy(c), cycle: e.cycle, updatedAt: "now" }])));
};

describe("dispatch", () => {
  it("queues open trusted escalations not yet investigated this cycle, ahead of every routine job", () => {
    const untrusted = { ...opened({ url: "https://github.com/o/r/issues/8", trusted: false, reason: "marker" }) } as Event;
    const done: Event = { event: "triaged", url: "https://github.com/o/r/issues/9", at: "x", cycle: 1, attribution: "strong", note: "n" };
    const all = fold([opened(), untrusted, opened({ url: "https://github.com/o/r/issues/9" }), done], T0);
    const t = listed(all);
    expect(t.map((x) => x.url)).toEqual([URL]);
    expect(t[0]).toMatchObject({ kind: "security", head: "cycle:1", priority: PRIORITY.high });
    expect(securityTargets(all, { ...cfg, respond: false }, {})).toEqual([]);
    const routine: Target = { url: "https://github.com/o/r/pull/1", scope: "s", head: "h", updated: "u", priority: 0 };
    const { start } = plan({}, [routine, { ...t[0]!, kind: "security" }], T0, () => false, 1);
    expect(start.map((j) => j.url)).toEqual([URL]);
  });
  it("a reopen of an investigated escalation is new work", () => {
    const ev: Event[] = [opened(), { event: "triaged", url: URL, at: "x", cycle: 1, attribution: "weak", note: "n" }, closed("2026-12-01T01:00:00Z"), { event: "reopened", url: URL, at: "2026-12-01T02:00:00Z", by: "o" }];
    expect(listed(fold(ev, T0)).map((t) => t.head)).toEqual(["cycle:2"]);
  });
});

describe("retriage", () => {
  it("voids this cycle's investigations so the Issue is queued again", () => {
    const t: Event = { event: "triaged", url: URL, at: "2026-12-01T01:00:00Z", cycle: 1, attribution: "none", note: "audit log unread" };
    const r: Event = { event: "retriage", url: URL, at: "2026-12-01T02:00:00Z", cycle: 1, reason: "audit log unread" };
    expect(listed(fold([opened(), t], T0)).length).toBe(0);
    expect(listed(fold([opened(), t, r], T0)).map((x) => x.head)).toEqual(["cycle:1"]);
    // A finished job at the same key would stay done; the retriage time moves the key.
    const [target] = listed(fold([opened(), t, r], T0));
    const done = { [URL]: { ...target!, kind: "security" as const, updated: "", state: "done" as const, attempts: 1, enqueued_at: "x" } };
    expect(plan(done, [target!], T0, () => false).start.map((j) => j.url)).toEqual([URL]);
    const again: Event = { ...t, at: "2026-12-01T03:00:00Z", attribution: "strong" };
    expect(fold([opened(), t, r, again], T0)[0]).toMatchObject({ triaged: true, attribution: "strong" });
  });
});

describe("sync", () => {
  it("keeps history but requires a current hand-off before dispatch, worker launch and reporting", () => {
    const p = tmp(), seen = p + "_seen";
    let current = issue(), fail = true, edits = 0, visible = true;
    const run = (a: string[]) => {
      if (a[1] === "list") return JSON.stringify(visible ? [current] : []);
      if (a[1] === "view") return JSON.stringify(current);
      if (a[1] === "edit") {
        edits++;
        if (fail) throw new Error("claim refused");
        current = issue({ labels: [{ name: "escalation" }, { name: "factory:paused" }] });
        return "";
      }
      return "[]";
    };
    const all = () => fold(readEvents(p), T0);
    const targets = (c = cfg) => securityTargets(all(), c, store.doc(seen + "_active", {}));
    const refresh = (c = cfg) => sync(c, T0, run, p, seen);
    refresh();
    expect(targets()).toEqual([]);
    expect(securityTargets(all(), cfg, {})).toEqual([]);
    fail = false;
    for (const change of [{ body: "" }, { body: "<!-- alert sns:other -->" }, { labels: [] }, { author: null }, { state: "CLOSED" as const }]) {
      current = issue(change);
      refresh();
      expect(targets()).toEqual([]);
    }
    expect(edits).toBe(1);
    current = issue();
    refresh();
    expect(targets()).toEqual([]); // edit confirmation is still pending
    refresh();
    expect(targets()).toHaveLength(1);
    expect(targets({ ...cfg, repos: ["o/elsewhere"] })).toEqual([]);
    expect(targets({ ...cfg, authors: ["other"] })).toEqual([]);
    const allowed = (cycle = "cycle:1") => authorize(all()[0]!, cfg, cycle, run, seen);
    expect(allowed()).toBe(true);
    expect(allowed("cycle:2")).toBe(false);
    current = issue();
    expect(allowed()).toBe(false);
    refresh();
    expect(targets()).toEqual([]);
    expect(edits).toBe(2);
    const optional = { ...cfg, claim_label: null };
    refresh(optional);
    expect(targets(optional)).toHaveLength(1);
    visible = false;
    refresh(optional);
    expect(targets(optional)).toEqual([]);
    expect(readEvents(p).map(e => e.event)).toEqual(["opened", "claimed"]);
  });

  it("does not claim a changed Issue or dispatch from a failed refresh", () => {
    const p = tmp(), seen = p + "_seen";
    let edits = 0;
    const run = (a: string[]) => {
      if (a[1] === "list") return JSON.stringify([issue()]);
      if (a[1] === "view") return JSON.stringify(issue({ labels: [] }));
      if (a[1] === "edit") edits++;
      return "[]";
    };
    sync(cfg, T0, run, p, seen);
    expect(edits).toBe(0);
    sync({ ...cfg, claim_label: null }, T0, run, p, seen);
    expect(() => sync(cfg, T0, () => { throw new Error("unavailable"); }, p, seen)).toThrow("unavailable");
    expect(store.doc<unknown>(seen + "_active", null)).toEqual({});
  });

  it("ingests once, reads timelines only on change, and claims each open trusted Issue once per cycle", () => {
    const p = tmp();
    const calls: string[][] = [];
    const run = (a: string[]) => {
      calls.push(a);
      if (a[0] === "issue" && a[1] === "list") return JSON.stringify([issue(), issue({ url: "https://github.com/o/r/issues/8", number: 8, author: { login: "mallory" } })]);
      if (a[1] === "view") return JSON.stringify(issue());
      if (a[0] === "api") return JSON.stringify([[{ event: "labeled" }]]);
      return "";
    };
    sync(cfg, T0, run, p, `${p}_seen`);
    expect(listed(fold(readEvents(p), T0))[0]?.origin).toEqual({ checked_at: new Date(T0).toISOString(), label: true, author: true, marker: true });
    expect(calls.filter((a) => a[0] === "api").length).toBe(2);
    expect(calls.filter((a) => a[1] === "edit")).toEqual([["issue", "edit", "7", "--repo", "o/r", "--add-label", "factory:paused"]]);
    calls.length = 0;
    const again = sync(cfg, T0, run, p, `${p}_seen`);
    expect(again.fresh).toEqual([]);
    expect(calls.filter((a) => a[0] === "api" || a[1] === "edit")).toEqual([]);
    expect(stats(fold(readEvents(p), T0))).toMatchObject({ trusted: 1, untrusted: 1, unresolved: 1, verified: 0 });
  });
});

describe("worker", () => {
  it("runs with only the read-only profile and without write tools", () => {
    const env = workerEnv({ AWS_ACCESS_KEY_ID: "k", AWS_SECRET_ACCESS_KEY: "s", AWS_SESSION_TOKEN: "t", AWS_PROFILE: "admin", HOME: "/h" }, cfg);
    expect(env).toEqual({ HOME: "/h", AWS_PROFILE: "readonly" });
    const args = workerArgs(["claude", "--x", "-p", "prompt"])!;
    expect(args.slice(-2)).toEqual(["-p", "prompt"]);
    expect(args).toContain("Bash(gh issue close:*)");
    expect(args).toContain("Bash(aws sts assume-role:*)");
  });
  it("never starts on a runner that cannot enforce the deny list", () => {
    expect(workerArgs(["codex", "exec", "--json", "prompt"])).toBeNull();
  });
});

describe("verdict", () => {
  it("records strong only on the event's own credential issuance and a specific record", () => {
    const rec = "https://github.com/o/r/pull/358";
    // Same session name, earlier writes by another issuance: no basis tying this issuance.
    expect(verdictError("strong", {})).toMatch(/at most weak/);
    expect(verdictError("strong", { basis: "session-name", issuance: "1b5f2165", record: rec })).toMatch(/at most weak/);
    expect(verdictError("strong", { basis: "own-credential", record: rec })).toMatch(/--issuance/);
    expect(verdictError("strong", { basis: "own-credential", issuance: "a85105f0" })).toMatch(/--record/);
    expect(verdictError("strong", { basis: "own-credential", issuance: "a85105f0", record: rec })).toBeNull();
    expect(verdictError("strong", { basis: "named-issuance", issuance: "1b5f2165", record: rec })).toBeNull();
    expect(verdictError("weak", {})).toBeNull();
    expect(verdictError("none", {})).toBeNull();
  });
});
