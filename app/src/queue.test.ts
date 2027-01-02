import { STATE_ROOT } from "./lib/paths.ts";
import { afterAll, describe, expect, it, test } from "bun:test";
import { createServer } from "node:net";
import * as store from "./lib/store.ts";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { argv, authDiagnostic, accessEnv, CONFIG_PAUSE_MS, GH_RATE_PAUSE_MS, conflicting, undecided, exitPath, pausedUntil, providerPausePath, providerPausedUntil, queuePath, rateLimitPath, readQueue, recordExit, reviewPrompt, tick } from "./queue.ts";
import { BACKOFF_MS, ciKey, launchFailed, concurrency, MAX_ATTEMPTS, MAX_REVIVALS, plan, RATE_LIMIT_FALLBACK_MS, rateLimitUntil, resumeArgs, settleExits, scopeExcluder, takenByOther, targets, type Queue, type Target } from "./queue.ts";
import { probeRunners } from "./lib/worker.ts";
import { readWorkerReadiness, writeWorkerReadiness } from "./lib/token-sso.ts";
import { alerts } from "./logs.ts";
import { readRuns, runGate, runPolicy } from "./lib/run-budget.ts";
import { skillRef } from "./lib/extensions.ts";
import { normalizeChecks } from "./reviewctl/core.ts";

const T = (n: number, head = "h1", updated = "u1"): Target => ({ url: `https://github.com/example-org/r/pull/${n}`, scope: "s", head, updated, priority: 50 });
const dead = () => false;
const none = () => false;
const alive = () => true;

describe("cold-start queue ticks", () => {
  it("reconciles a stale job and stays idle without probing GitHub or opening worker logs", () => {
    const root = mkdtempSync(join(tmpdir(), "queue-idle-"));
    mkdirSync(join(root, "config"));
    const gh = join(root, "gh");
    writeFileSync(gh, '#!/bin/sh\necho called > "$0.called"\n', { mode: 0o755 });
    writeFileSync(join(root, "config/config.toml"), `gh_path = ${JSON.stringify(gh)}`);
    mkdirSync(join(root, "logs"));
    store.setMap(queuePath(root), plan({}, [T(1)], 0, dead).queue);
    for (let i = 0; i < 6; i++) expect(tick(root, [], i * 15_000)).toEqual([]);
    expect(readQueue(root)).toEqual({});
    expect(existsSync(gh + ".called")).toBe(false);
    expect(existsSync(join(root, "logs/review-poller"))).toBe(false);
  });

  it("runs a worker after readiness and rate-limit preflight pass, then reconciles its failed exit", async () => {
    const root = mkdtempSync(join(tmpdir(), "queue-dispatch-"));
    mkdirSync(join(root, "config"));
    mkdirSync(join(root, "logs/review-poller"), { recursive: true });
    store.setDoc(join(root, "worker_readiness"), { ready: true, checked_at: "", blockers: [] });
    const gh = join(root, "gh");
    writeFileSync(gh, `#!/bin/sh\necho '{"core":{"remaining":5000,"limit":5000,"reset":9999999999},"graphql":{"remaining":5000,"limit":5000,"reset":9999999999}}'\n`, { mode: 0o755 });
    writeFileSync(join(root, "config/config.toml"), [
      `gh_path = ${JSON.stringify(gh)}`,
      `worker_command = ["/bin/sh", "-c", 'case "$0" in *COLLECTED) echo local-worker;; esac; exit 1', "review"]`,
    ].join("\n"));
    mkdirSync(join(root, "app/src"), { recursive: true });
    writeFileSync(join(root, "app/src/review-context.ts"), 'console.log(" COLLECTED")');
    const url = T(1).url;
    const rows = [{ url, status: "queued", relevance: { verdict: "relevant" }, intake: { scope: "s", head_sha: "h" } }];
    expect(tick(root, rows, 0).map((j) => j.url)).toEqual([url]);
    const deadline = Date.now() + 3000;
    while (readQueue(root)[url]?.exit_code == null && Date.now() < deadline) await Bun.sleep(10);
    expect(readFileSync(join(root, "logs/review-poller/worker.log"), "utf8")).toBe("local-worker\n");
    expect(readFileSync(exitPath(root, url), "utf8")).toBe("1\n");
    expect(tick(root, rows, 1)).toEqual([]);
    expect(readQueue(root)[url]).toMatchObject({ state: "waiting", attempts: 1, next_at: new Date(1 + BACKOFF_MS).toISOString() });
  });

  it("holds only the failed login, including the last-attempt runner, until the next successful probe", async () => {
    const root = mkdtempSync(join(tmpdir(), "queue-login-"));
    mkdirSync(join(root, "config"));
    mkdirSync(join(root, "app/src"), { recursive: true });
    const gh = join(root, "gh"), codex = join(root, "codex");
    writeFileSync(gh, `#!/bin/sh\necho '{"core":{"remaining":5000,"limit":5000,"reset":9999999999},"graphql":{"remaining":5000,"limit":5000,"reset":9999999999}}'\n`, { mode: 0o755 });
    writeFileSync(codex, '#!/bin/sh\necho launched >> "$0.called"\n', { mode: 0o755 });
    writeFileSync(join(root, "app/src/review-context.ts"), "");
    writeFileSync(join(root, "app/src/tasks.ts"), "");
    const command = [codex, "exec", "prompt"];
    const config = `gh_path = ${JSON.stringify(gh)}
worker_command = ["/usr/bin/true", "-p", "prompt"]
[worker_commands]
task = ${JSON.stringify(command)}
escalate = ${JSON.stringify(command)}`;
    writeFileSync(join(root, "config/config.toml"), config);
    const cfg = Bun.TOML.parse(config);
    const failed = await probeRunners(cfg, async () => ({ code: 1, out: "not logged in" }));
    expect(await probeRunners(cfg, async () => { throw new Error("spawn failed"); })).toEqual(failed);
    const task = T(3), rows = [T(1), T(2)].map(({ url }) => ({ url, status: "queued", relevance: { verdict: "relevant" }, intake: { scope: "s", head_sha: "h" } }));
    const run = () => tick(root, rows, Date.now(), [], [task]);
    writeWorkerReadiness(root, ["GitHub unavailable"], Date.now(), failed);
    expect(run()).toEqual([]);
    const q = readQueue(root);
    q[T(2).url]!.attempts = MAX_ATTEMPTS - 1;
    store.setMap(queuePath(root), q);
    writeWorkerReadiness(root, [], Date.now(), failed);
    expect(alerts(root, []).some((a) => a.msg.includes("codex workers paused"))).toBe(true);
    expect(run().map((j) => j.url)).toEqual([T(1).url]);
    expect(readQueue(root)[task.url]).toMatchObject({ state: "waiting", attempts: 0 });
    expect(readQueue(root)[T(2).url]).toMatchObject({ state: "waiting", attempts: MAX_ATTEMPTS - 1 });
    expect(existsSync(codex + ".called")).toBe(false);
    async function waitForExit(url: string) {
      const deadline = Date.now() + 3000;
      while (readQueue(root)[url]?.exit_code == null && Date.now() < deadline)
        await new Promise<void>((resolve) => setImmediate(resolve));
      expect(readQueue(root)[url]?.exit_code).toBe(0);
    }
    await waitForExit(T(1).url);
    const ok = await probeRunners(cfg, async () => ({ code: 0, out: "Logged in using ChatGPT" }));
    writeWorkerReadiness(root, [], Date.now(), ok);
    expect(alerts(root, []).some((a) => a.msg.includes("codex workers paused"))).toBe(false);
    expect(run().map((j) => j.url).sort()).toEqual([T(2).url, task.url]);
    await Promise.all([waitForExit(T(2).url), waitForExit(task.url)]);
    expect(readFileSync(codex + ".called", "utf8")).toBe("launched\nlaunched\n");
  });

  it("runs a last attempt on its own runner while the escalate runner is at its usage limit, and keeps a hand-off waiting", async () => {
    const root = mkdtempSync(join(tmpdir(), "queue-escalate-limit-"));
    mkdirSync(join(root, "config"));
    mkdirSync(join(root, "app/src"), { recursive: true });
    writeFileSync(join(root, "app/src/review-context.ts"), "");
    const gh = join(root, "gh"), codex = join(root, "codex");
    writeFileSync(gh, `#!/bin/sh\necho '{"core":{"remaining":5000,"limit":5000,"reset":9999999999},"graphql":{"remaining":5000,"limit":5000,"reset":9999999999}}'\n`, { mode: 0o755 });
    writeFileSync(codex, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const config = `gh_path = ${JSON.stringify(gh)}
worker_command = ${JSON.stringify([codex, "exec", "prompt"])}
[worker_commands]
escalate = ["/usr/bin/true", "-p", "prompt"]`;
    writeFileSync(join(root, "config/config.toml"), config);
    writeWorkerReadiness(root, [], Date.now(), await probeRunners(Bun.TOML.parse(config), async () => ({ code: 0, out: "Logged in using ChatGPT" })));
    const rows = [T(1), T(2)].map(({ url }) => ({ url, status: "queued", relevance: { verdict: "relevant" }, intake: { scope: "s", head_sha: "h" } }));
    const run = () => tick(root, rows, Date.now());
    const pause = (reason: string) => store.setDoc(providerPausePath(root, "claude"), { until: new Date(Date.now() + 3600_000).toISOString(), reason });
    writeWorkerReadiness(root, ["GitHub unavailable"], Date.now(), {});
    run();
    const q = readQueue(root);
    for (const j of Object.values(q)) j.attempts = MAX_ATTEMPTS - 1;
    q[T(2).url]!.escalate = true;
    store.setMap(queuePath(root), q);
    writeWorkerReadiness(root, [], Date.now(), await probeRunners(Bun.TOML.parse(config), async () => ({ code: 0, out: "Logged in using ChatGPT" })));
    pause("worker_config_failed");
    expect(run()).toEqual([]);
    pause("provider_rate_limit");
    expect(run().map((j) => j.url)).toEqual([T(1).url]);
    expect(readQueue(root)[T(1).url]).toMatchObject({ attempts: MAX_ATTEMPTS, provider: "codex", model: "default" });
    expect(readQueue(root)[T(2).url]).toMatchObject({ state: "waiting", attempts: MAX_ATTEMPTS - 1 });
  });

  it("holds an incompatible security escalation without failing ticks or blocking a review", async () => {
    const root = mkdtempSync(join(tmpdir(), "queue-security-"));
    mkdirSync(join(root, "config"));
    mkdirSync(join(root, "app/src"), { recursive: true });
    writeFileSync(join(root, "app/src/review-context.ts"), "");
    const gh = join(root, "gh"), codex = join(root, "codex");
    writeFileSync(gh, `#!/bin/sh\necho '{"core":{"remaining":5000,"limit":5000,"reset":9999999999},"graphql":{"remaining":5000,"limit":5000,"reset":9999999999}}'\n`, { mode: 0o755 });
    writeFileSync(codex, '#!/bin/sh\necho launched > "$0.called"\n', { mode: 0o755 });
    const config = `gh_path = ${JSON.stringify(gh)}
worker_command = ["/usr/bin/true", "-p", "prompt"]
[worker_commands]
escalate = ${JSON.stringify([codex, "exec", "prompt"])}`;
    writeFileSync(join(root, "config/config.toml"), config);
    const checks = await probeRunners(Bun.TOML.parse(config), async () => ({ code: 0, out: "Logged in using ChatGPT" }));
    writeWorkerReadiness(root, [], Date.now(), checks);
    const security = { ...T(1), kind: "security" as const, scope: "security" };
    const job = { ...security, state: "waiting", enqueued_at: new Date().toISOString(), attempts: MAX_ATTEMPTS - 1 };
    store.setMap(queuePath(root), { [security.url]: job });
    const url = T(2).url;
    const rows = [{ url, status: "queued", relevance: { verdict: "relevant" }, intake: { scope: "s", head_sha: "h" } }];
    const run = () => tick(root, rows, Date.now(), [], [], [security]);
    expect(run().map((j) => j.url)).toEqual([url]);
    const deadline = Date.now() + 3000;
    while (readQueue(root)[url]?.exit_code == null && Date.now() < deadline)
      await new Promise<void>((resolve) => setImmediate(resolve));
    expect(readQueue(root)[url]?.exit_code).toBe(0);
    expect(run()).toEqual([]);
    expect(readQueue(root)[security.url]).toMatchObject({ state: "waiting", attempts: MAX_ATTEMPTS - 1 });
    expect(existsSync(codex + ".called")).toBe(false);
  });

  it("records a run once when a tick reads its exit file before the exit event", () => {
    const root = mkdtempSync(join(tmpdir(), "queue-early-exit-"));
    const url = T(1).url;
    const job = { ...T(1), state: "running" as const, attempts: 1, enqueued_at: "", pid: 999_999, session_id: "s1", provider: "codex", kind: "task" as const, scope: "review", log_offset: 5 };
    store.setMap(queuePath(root), { [url]: job });
    mkdirSync(join(root, "logs/review-poller/exit"), { recursive: true });
    writeFileSync(join(root, "logs/review-poller/worker.log"), "past\nown\n");
    writeFileSync(exitPath(root, url), "1\n");
    tick(root, [], 1, [], [{ ...T(1), scope: "review" }]);
    recordExit(root, url, 999_999, 1); // the late event
    expect(readRuns(root, Date.now()).map((r) => [r.event, r.session_id, r.exit_code])).toEqual([["exit", "s1", 1]]);
    expect(store.rows(join(root, "tier_outcomes"))).toHaveLength(1);
    expect(readQueue(root)[url]).toMatchObject({ state: "waiting", exit_code: 1 });
  });

  it("retries a clean judge run that left the PR still awaiting a verdict", () => {
    const t = { ...T(1), kind: "judge" as const, updated: "" };
    const job = { ...t, state: "done" as const, attempts: 1, enqueued_at: "", exit_code: 0 };
    const { queue } = plan({ [t.url]: job }, [t], 10, dead, 50, 5, () => 0);
    expect(queue[t.url]).toMatchObject({ state: "waiting", next_at: new Date(10 + BACKOFF_MS).toISOString() });
    const spent = plan({ [t.url]: { ...job, attempts: MAX_ATTEMPTS } }, [t], 10, dead, 50, 5, () => 0);
    expect(spent.queue[t.url].state).toBe("exhausted");
  });

  it("returns ghtkn auth failures to waiting without spending an attempt", () => {
    const url = T(1).url;
    const job = { ...T(1), state: "running" as const, attempts: 1, enqueued_at: "", pid: 1, exit_code: 1, error: "worker_auth_unavailable" };
    const { queue, start } = plan({ [url]: job }, [T(1)], 10, dead, 50, 5, () => 0);
    expect(queue[url]).toMatchObject({ state: "waiting", attempts: 0, error: undefined });
    expect(start).toEqual([]);
  });
});

describe("queue plan", () => {
  it("caps concurrency and starts the rest later", () => {
    const { queue, start } = plan({}, [T(1), T(2), T(3)], 0, dead, 2);
    expect(start.length).toBe(2);
    for (const j of start) j.pid = 1;
    expect(Object.values(queue).filter((j) => j.state === "waiting").length).toBe(1);
    const again = plan(queue, [T(1), T(2), T(3)], 1, alive, 2);
    expect(again.start).toEqual([]);
  });
  it("retries a failed run after backoff and stops at the limit", () => {
    let q: Queue = {};
    let now = 0;
    for (let i = 1; i <= MAX_ATTEMPTS; i++) {
      const r = plan(q, [T(1)], now, dead);
      expect(r.start.length).toBe(1);
      for (const j of r.start) j.pid = 99;
      q = r.queue;
      now += 1;
      const settled = plan(q, [T(1)], now, dead);
      q = settled.queue;
      expect(settled.start).toEqual([]); // backoff
      now += BACKOFF_MS;
    }
    expect(q[T(1).url].state).toBe("exhausted");
    expect(plan(q, [T(1)], now + BACKOFF_MS, dead).start).toEqual([]);
  });
  it("drops finished jobs and resets the budget on a new head", () => {
    const { queue } = plan({}, [T(1)], 0, dead);
    queue[T(1).url].pid = 1;
    expect(plan(queue, [], 1, dead).queue).toEqual({});
    const exhausted: Queue = { [T(1).url]: { ...T(1), state: "exhausted", attempts: 3, enqueued_at: "" } };
    const r = plan(exhausted, [T(1, "h2")], 2, dead);
    expect(r.start[0].attempts).toBe(1);
  });
});

describe("requested reviews", () => {
  it("starts a requested judge ahead of an older backlog", () => {
    const backlog = plan({}, [T(1), T(2)], 0, dead, 0).queue;
    const asked = { ...T(3), kind: "judge" as const, requested: true };
    expect(plan(backlog, [T(1), T(2), asked], 1, dead, 1).start.map((j) => j.url)).toEqual([asked.url]);
  });
  const run = (t: Target) => {
    const r = plan({}, [t], 0, dead);
    r.start[0].pid = 9;
    r.start[0].exit_code = 0;
    return r.queue;
  };
  it("retries a requested review that exited clean but left the row queued", () => {
    const t = { ...T(1), requested: true };
    const q = plan(run(t), [t], 1, dead).queue;
    expect(q[t.url].state).toBe("waiting");
    expect(q[t.url].next_at).toBeDefined();
  });
  it("reopens an already-done hold once the PR is requested", () => {
    const done: Queue = { [T(1).url]: { ...T(1), state: "done", attempts: 1, enqueued_at: "", exit_code: 0 } };
    const r = plan(done, [{ ...T(1), requested: true }], 1, dead);
    expect(r.start.map((j) => j.url)).toEqual([T(1).url]);
  });
  it("treats dependency bot PRs as editable and reopens their silent holds", () => {
    const row = { url: T(1).url, status: "queued", relevance: { verdict: "relevant" }, intake: { scope: "s", head_sha: "h" }, live: { author: { login: "app/dependabot" } } };
    const t = targets([row], none)[0];
    expect(t.editable).toBe(true);
    const done: Queue = { [t.url]: { ...t, state: "done", attempts: 1, enqueued_at: "", exit_code: 0 } };
    expect(plan(done, [t], 1, dead).start.map((j) => j.url)).toEqual([t.url]);
  });
  it("skips an unrequested review while the PR conflicts with its base", () => {
    const row = (active: boolean, login = "dev") => ({ url: T(1).url, status: "queued", relevance: { verdict: "relevant" }, intake: { scope: "s", head_sha: "h" }, review_request: { active }, live: { author: { login }, mergeable: "CONFLICTING" } });
    expect(targets([row(false)], none)).toEqual([]);
    expect(targets([row(true)], none)[0].requested).toBe(true);
    expect(targets([row(false, "app/dependabot")], none)[0].editable).toBe(true);
    const owned = { ...row(false), intake: { source: "review-poller", scope: "s" } };
    expect(targets([owned], scopeExcluder([{ name: "s", owned: true }]))[0].requested).toBe(true);
  });
  it("skips an unrequested review while a required check failed", () => {
    const failed = [{ __typename: "CheckRun", name: "check", status: "COMPLETED", conclusion: "FAILURE" }];
    const row = (active: boolean, login = "dev") => ({ url: T(1).url, status: "queued", relevance: { verdict: "relevant" }, intake: { scope: "s", head_sha: "h" }, review_request: { active }, live: { author: { login }, mergeable: "MERGEABLE", checks: failed } });
    expect(targets([row(false)], none)).toEqual([]);
    expect(targets([row(true)], none)[0].requested).toBe(true);
    expect(targets([row(false, "app/dependabot")], none)[0].editable).toBe(true);
    const green = { ...row(false), live: { ...row(false).live, checks: [] } };
    expect(targets([green], none).length).toBe(1);
  });
  it("keeps an unrequested clean hold done", () => {
    expect(plan(run(T(1)), [T(1)], 1, dead).queue[T(1).url].state).toBe("done");
  });
  it("marks requested only for queued rows with an active request", () => {
    const row = (active: boolean) => ({ url: T(1).url, status: "queued", relevance: { verdict: "relevant" }, intake: { scope: "s", head_sha: "h" }, review_request: { active } });
    expect(targets([row(true)], none)[0].requested).toBe(true);
    expect(targets([row(false)], none)[0].requested).toBeUndefined();
    // A scope that excludes the repo still keeps a PR GitHub asked me to review.
    const all = () => true;
    expect(targets([row(true)], all).length).toBe(1);
    expect(targets([row(false)], all)).toEqual([]);
  });
  it("keeps a PR another tool asked me to review even when a peer already reviewed it", () => {
    const live = { author: { login: "dev" }, latestReviews: [{ author: { login: "peer" }, state: "COMMENTED" }] };
    const row = (extra: object) => ({ url: T(1).url, status: "queued", relevance: { verdict: "relevant" }, intake: { head_sha: "h" }, live, ...extra });
    expect(targets([row({})], none, new Set())).toEqual([]);
    const asked = targets([row({ review_requests: [{ source: "jira", from: "OPS-1", strength: "required" }] })], none, new Set());
    expect(asked.map((t) => [t.scope, t.requested])).toEqual([["direct", true]]);
  });
});

describe("queue completion", () => {
  const recorded = (n: number, evidence: string | null): Target => ({ ...T(n), evidence });
  it("treats a clean exit with a recorded verdict as done until the PR changes", () => {
    const r = plan({}, [T(1)], 0, dead);
    r.start[0].pid = 5;
    r.start[0].exit_code = 0;
    const settled = plan(r.queue, [recorded(1, "sha-new")], 1, dead);
    expect(settled.queue[T(1).url].state).toBe("done");
    expect(plan(settled.queue, [T(1)], 1 + BACKOFF_MS, dead).start).toEqual([]);
    expect(plan(settled.queue, [T(1, "h1", "u2")], 2, dead).start.length).toBe(1);
  });
  it("treats a clean exit without new evidence as a hold that waits for a PR change", () => {
    for (const [before, after] of [[null, null], ["sha-old", "sha-old"]]) {
      const r = plan({}, [recorded(1, before)], 0, dead);
      r.start[0].pid = 5;
      r.start[0].exit_code = 0;
      const q = plan(r.queue, [recorded(1, after)], 1, dead).queue;
      expect(q[T(1).url].state).toBe("done");
      expect(plan(q, [recorded(1, after)], 1 + BACKOFF_MS, dead).start).toEqual([]);
    }
  });
  it("retries a crash", () => {
    const r = plan({}, [T(1)], 0, dead);
    r.start[0].pid = 5;
    r.start[0].exit_code = 1;
    expect(plan(r.queue, [T(1)], 1, dead).queue[T(1).url].state).toBe("waiting");
  });
});

describe("takenByOther", () => {
  const me = new Set(["me"]);
  const rv = (login: string, state: string) => ({ author: { login }, state });
  const r = (author: string, reviews: object[], reviewDecision = "REVIEW_REQUIRED") => ({ live: { author: { login: author }, reviewDecision, latestReviews: reviews } });
  it("skips a PR another human already reviews", () => {
    expect(takenByOther(r("dev", [rv("peer", "COMMENTED")]), me)).toBe(true);
    expect(takenByOther(r("dev", [rv("peer", "APPROVED")], "APPROVED"), me)).toBe(true);
  });
  it("ignores my own, the author's and bot reviews", () => {
    expect(takenByOther(r("dev", [rv("Me", "APPROVED"), rv("dev", "COMMENTED"), rv("coderabbitai", "COMMENTED"), rv("x[bot]", "APPROVED")]), me)).toBe(false);
  });
  it("keeps PRs that still need my approval", () => {
    expect(takenByOther(r("app/dependabot", [rv("peer", "APPROVED")], "APPROVED"), me)).toBe(false);
    expect(takenByOther(r("dev", [rv("peer", "APPROVED")]), me)).toBe(false);
  });
  it.each(["COMMENTED", "APPROVED", "CHANGES_REQUESTED"])("keeps owned work after a peer %s without bypassing scope, drafts or evidence", state => {
    const row = { url: T(1).url, status: "queued", relevance: { verdict: "relevant", reason: "earlier judgment" },
      intake: { source: "review-poller", scope: "s" }, live: { ...r("dev", [rv("peer", state)], "APPROVED").live, headRefOid: "h" } };
    const scope = scopeExcluder([{ name: "s", owned: true }]);
    expect(takenByOther(row, me, scope)).toBe(false);
    expect(targets([row], scope, me)[0]).toMatchObject({ requested: true });
    expect(targets([{ ...row, relevance: { verdict: "relevant", reason: "owned review scope s" } }], scopeExcluder([{ name: "s" }]), me)).toEqual([]);
    expect(targets([row], scopeExcluder([{ name: "s", owned: true, repos: ["other/repo"] }]), me)).toEqual([]);
    expect(targets([{ ...row, live: { ...row.live, isDraft: true } }], scope, me)).toEqual([]);
    expect(targets([{ ...row, approval: { head_sha: "h" }, evidence_sha256: "valid" }], scope, me)).toEqual([]);
  });
  it("drops unrequested queued rows only", () => {
    const row = (o: object) => ({ url: T(1).url, status: "queued", relevance: { verdict: "relevant" }, intake: { source: "review-poller", scope: "s" }, live: { headRefOid: "h", author: { login: "dev" }, reviewDecision: "CHANGES_REQUESTED", latestReviews: [rv("peer", "CHANGES_REQUESTED")] }, ...o });
    expect(targets([row({})], none, me).length).toBe(0);
    expect(targets([row({ review_request: { active: true } })], none, me).length).toBe(1);
  });
  it("only suppresses unrequested work on a head I approved outside the ledger", () => {
    const mine = (oid: string, login = "me") => ({ url: T(1).url, status: "queued", relevance: { verdict: "relevant" }, review_request: { active: true }, live: { headRefOid: "h", author: { login: "dev" }, latestReviews: [{ author: { login }, state: "APPROVED", commit: { oid } }] } });
    expect(targets([mine("h")], none, me).length).toBe(1);
    expect(targets([{ ...mine("h"), review_request: null }], none, me)).toEqual([]);
    expect(targets([mine("old")], none, me).length).toBe(1);
    expect(targets([mine("h", "peer")], none, me).length).toBe(1);
    // gh pr view: latestReviews carries an empty commit.oid; the head is in reviews.
    const gh = (reviews: object[], latest = "APPROVED") => ({ url: T(1).url, status: "queued", relevance: { verdict: "relevant" }, live: { headRefOid: "h", author: { login: "dev" }, latestReviews: [{ author: { login: "me" }, state: latest, commit: { oid: "" } }], reviews } });
    const rev = (state: string, oid: string, login = "me") => ({ author: { login }, state, commit: { oid } });
    expect(targets([gh([rev("APPROVED", "h")])], none, me).length).toBe(0);
    expect(targets([gh([rev("APPROVED", "h"), rev("COMMENTED", "h")])], none, me).length).toBe(0);
    expect(targets([gh([rev("APPROVED", "old")])], none, me).length).toBe(1);
    expect(targets([gh([rev("APPROVED", "h"), rev("CHANGES_REQUESTED", "h")])], none, me).length).toBe(1);
    expect(targets([gh([rev("APPROVED", "h")], "DISMISSED")], none, me).length).toBe(1);
    expect(targets([gh([rev("APPROVED", "h", "peer")])], none, me).length).toBe(1);
  });
});

describe("queue targets", () => {
  const row = (o: object) => ({ url: "https://github.com/example-org/r/pull/1", priority: 50, intake: { source: "review-poller", scope: "s" }, live: { headRefOid: "h" }, ...o });
  it("hands unjudged rows to a judge run, never to review", () => {
    expect(targets([row({ status: "candidate" })], none).map((t) => t.kind)).toEqual(["judge"]);
    expect(targets([row({ status: "candidate", review_request: { active: true } })], none).map((t) => t.kind)).toEqual(["judge"]);
    expect(targets([row({ status: "queued" })], none).map((t) => t.kind)).toEqual(["judge"]);
    expect(targets([row({ status: "dismissed" })], none)).toEqual([]);
  });
  it("picks queued rows (unscoped ones as direct) and pending verifications, skipping approved heads", () => {
    expect(targets([row({ status: "queued" })], none).length).toBe(1);
    expect(targets([row({ status: "queued", relevance: { verdict: "relevant" }, approval: { head_sha: "h", verification: "confirmed" }, evidence_sha256: "e" })], none).length).toBe(0);
    expect(targets([row({ status: "queued", relevance: { verdict: "relevant" }, approval: { head_sha: "h", verification: "confirmed" }, evidence_sha256: null })], none).length).toBe(1);
    expect(targets([row({ status: "queued", relevance: { verdict: "relevant" }, approval: { head_sha: "h", verification: "write-rejected" }, evidence_sha256: "e" })], none).length).toBe(1);
    expect(targets([row({ status: "approval_pending_verification", approval: { head_sha: "h", verification: "pending" } })], none).length).toBe(1);
    expect(targets([row({ status: "queued", relevance: { verdict: "relevant" }, intake: {} })], none)[0].scope).toBe("direct");
    expect(targets([row({ status: "queued", relevance: { verdict: "relevant" }, live: { headRefOid: "h", isDraft: true } })], none).length).toBe(0);
    expect(targets([row({ status: "queued", relevance: { verdict: "relevant" }, intake: {}, review_request: { active: true } })], none)[0].scope).toBe("direct");
    const ex = scopeExcluder([{ name: "s", exclude_repo_patterns: ["example-org/infra-*"] }]);
    expect(ex("https://github.com/example-org/infra-a/pull/1", "s")).toBe(true);
    expect(ex("https://github.com/example-org/infra-a/pull/1", "other")).toBe(true);
    expect(ex("https://github.com/example-org/infra-a/pull/1", "direct")).toBe(false);
    expect(ex("https://github.com/example-org/app/pull/1", "s")).toBe(false);
    const narrowed = scopeExcluder([{ name: "s", repos: ["example-org/keep"] }]);
    expect(narrowed("https://github.com/example-org/keep/pull/1", "s")).toBe(false);
    expect(narrowed("https://github.com/example-org/drop/pull/1", "s")).toBe(true);
    const aged = scopeExcluder([{ name: "s", max_age_days: 30 }], Date.parse("2026-12-01T00:00:00Z"));
    expect(aged("https://github.com/example-org/app/pull/1", "s", "2026-10-01T00:00:00Z")).toBe(true);
    expect(aged("https://github.com/example-org/app/pull/1", "s", "2026-11-20T00:00:00Z")).toBe(false);
    expect(targets([row({ status: "queued", relevance: { verdict: "relevant" }, evidence_sha256: "e" })], none)[0].evidence).toBe("e");
  });
  it("leaves an unrequested PR to its author while my change request stands on the head", () => {
    const me = new Set(["me"]);
    const cr = (head: string, state = "CHANGES_REQUESTED", extra = {}) =>
      row({ status: "queued", relevance: { verdict: "relevant" }, change_request: { head_sha: "h", standing_login: "me", review_node_id: "CR", body_sha256: "body", submitted_at: "2026-01-01", write_outcome: "confirmed" }, live: { headRefOid: head, changeRequestReviews: [{ login: "me", id: "CR", commit: "h", body_sha256: "body", submitted_at: "2026-01-01" }], latestReviews: [{ author: { login: "me" }, state }] }, ...extra });
    expect(targets([cr("h")], none, me)).toEqual([]);
    expect(targets([cr("new")], none, me).length).toBe(1);
    expect(targets([cr("h", "DISMISSED")], none, me).length).toBe(1);
    expect(targets([cr("h", "CHANGES_REQUESTED", { review_request: { active: true } })], none, me)[0].requested).toBe(true);
  });
});

describe("queue exit files", () => {
  const job = (state: any, exit_code?: number | null): Queue => ({
    u: { url: "u", scope: "s", head: "h", updated: "t", priority: 50, state, attempts: 1, enqueued_at: "", exit_code },
  });
  it("recovers a clean exit lost by a server restart, so it is not retried", () => {
    const q = settleExits(job("running"), () => "0\n");
    expect(q.u.exit_code).toBe(0);
    const { queue, start } = plan(q, [{ url: "u", scope: "s", head: "h", updated: "t", priority: 50, evidence: "e" }], 0, () => false);
    expect(queue.u.state).toBe("done");
    expect(start).toEqual([]);
  });
  it("keeps recorded codes and ignores missing or garbage files", () => {
    expect(settleExits(job("running", 1), () => "0").u.exit_code).toBe(1);
    expect(settleExits(job("running"), () => null).u.exit_code).toBeUndefined();
    expect(settleExits(job("running"), () => "x").u.exit_code).toBeUndefined();
    expect(settleExits(job("done"), () => "0").u.exit_code).toBeUndefined();
  });
});

describe("queue outage recovery", () => {
  const exhausted = (revivals = 0): Queue => ({ [T(1).url]: { ...T(1), state: "exhausted", attempts: MAX_ATTEMPTS, enqueued_at: "", revivals } });
  const finishing = (code: number): Queue => {
    const r = plan({}, [T(2)], 0, dead);
    r.start[0].pid = 7;
    r.start[0].exit_code = code;
    return r.queue;
  };
  it("revives exhausted jobs once another worker succeeds", () => {
    const r = plan({ ...exhausted(), ...finishing(0) }, [T(1)], 1, dead);
    expect(r.start.map((j) => j.url)).toEqual([T(1).url]);
    expect(r.start[0].attempts).toBe(1);
    expect(r.queue[T(1).url].revivals).toBe(1);
  });
  it("does not revive an exhausted task because an unrelated worker succeeded", () => {
    const t: Target = { ...T(1), kind: "task" };
    const task = { ...t, state: "exhausted" as const, attempts: MAX_ATTEMPTS, enqueued_at: "" };
    const r = plan({ [t.url]: task, ...finishing(0) }, [t], 1, dead);
    expect(r.queue[t.url].state).toBe("exhausted");
    expect(r.start).toEqual([]);
  });
  it("keeps exhausted jobs while workers still fail or the revival budget is spent", () => {
    expect(plan({ ...exhausted(), ...finishing(1) }, [T(1), T(2)], 1, dead).queue[T(1).url].state).toBe("exhausted");
    expect(plan({ ...exhausted(MAX_REVIVALS), ...finishing(0) }, [T(1)], 1, dead).queue[T(1).url].state).toBe("exhausted");
  });
  it("does not revive a job whose last run exited clean (a hold, not an outage)", () => {
    const held: Queue = { [T(1).url]: { ...exhausted()[T(1).url], exit_code: 0 } };
    expect(plan({ ...held, ...finishing(0) }, [T(1)], 1, dead).queue[T(1).url].state).toBe("exhausted");
  });
  it("revives an exhausted requested review after recovery, respecting backoff, gates and revival limits", () => {
    const held: Queue = { [T(1).url]: { ...exhausted()[T(1).url], exit_code: 0, requested: true } };
    const t = { ...T(1), requested: true };
    held[t.url].next_at = new Date(BACKOFF_MS).toISOString();
    const r = plan({ ...held, ...finishing(0) }, [t], 1, dead);
    expect(r.queue[t.url]).toMatchObject({ state: "waiting", attempts: 0, revivals: 1 });
    expect(r.start).toEqual([]);
    const pending = { ...t, updated: "u1|ci:pending" };
    const gated = { [t.url]: { ...r.queue[t.url], updated: pending.updated, enqueued_at: new Date(0).toISOString() } };
    expect(plan(gated, [pending], BACKOFF_MS, dead, 1, 1, undefined, runGate([], runPolicy({}), BACKOFF_MS)).start).toEqual([]);
    expect(plan(r.queue, [t], BACKOFF_MS, dead).start.map(j => j.url)).toEqual([t.url]);
    for (const block of [{ peer_ok: true }, { revivals: MAX_REVIVALS }]) {
      const q = { [t.url]: { ...held[t.url], ...block }, ...finishing(0) };
      expect(plan(q, [t], BACKOFF_MS, dead).queue[t.url].state).toBe("exhausted");
    }
  });
  it("does not revive a job that already failed while other workers succeeded", () => {
    const failed: Queue = { [T(1).url]: { ...T(1), state: "waiting", attempts: 1, enqueued_at: "", next_at: new Date(Date.now() + BACKOFF_MS).toISOString() } };
    const marked = plan({ ...failed, ...finishing(0) }, [T(1)], 1, dead).queue[T(1).url];
    expect(marked.peer_ok).toBe(true);
    const q: Queue = { [T(1).url]: { ...marked, state: "exhausted", attempts: MAX_ATTEMPTS, next_at: undefined }, ...finishing(0) };
    expect(plan(q, [T(1)], 1, dead).queue[T(1).url].state).toBe("exhausted");
  });
  it("revives a job whose later failures came after the peer success (outage began mid-retry)", () => {
    const failed: Queue = { [T(1).url]: { ...T(1), state: "waiting", attempts: 1, enqueued_at: "", next_at: new Date(Date.now() + BACKOFF_MS).toISOString() } };
    const marked = plan({ ...failed, ...finishing(0) }, [T(1)], 1, dead).queue[T(1).url];
    const failedAgain = plan({ [T(1).url]: { ...marked, state: "running", attempts: MAX_ATTEMPTS, pid: 7, exit_code: 1 } }, [T(1)], 2, dead).queue[T(1).url];
    expect(failedAgain.state).toBe("exhausted");
    expect(failedAgain.peer_ok).toBeUndefined();
    expect(plan({ [T(1).url]: failedAgain, ...finishing(0) }, [T(1)], 3, dead).queue[T(1).url].revivals).toBe(1);
  });
});

describe("authored jobs", () => {
  it("keeps an exhausted responder visible for diagnosis without asking a human or starting another attempt", () => {
    const root = mkdtempSync(join(tmpdir(), "authored-alert-"));
    const t = { ...T(1), kind: "authored" as const, scope: "authored-ci_failed" };
    const job = { ...t, state: "running" as const, attempts: MAX_ATTEMPTS, exit_code: 1, enqueued_at: "" };
    const { queue, start } = plan({ [t.url]: job }, [t], 1, dead);
    expect(start).toEqual([]);
    expect(queue[t.url].state).toBe("exhausted");
    store.setMap(queuePath(root), queue);
    expect(alerts(root, [])).toContainEqual(expect.objectContaining({ level: "error", links: [t.url] }));
    expect(plan(queue, [t], 2 * BACKOFF_MS, dead).start).toEqual([]);
  });
  it("keeps the kind and retries a failed re-check with backoff", () => {
    const t: Target = { url: "https://github.com/o/r/pull/9", kind: "authored", head: "h", updated: "ci_failed", priority: 60, scope: "authored" };
    const { queue, start } = plan({}, [t], 0, () => false);
    expect(start[0].kind).toBe("authored");
    queue[t.url].exit_code = 1;
    const r = plan(queue, [t], 1, () => false);
    expect(r.queue[t.url].state).toBe("waiting");
    expect(r.queue[t.url].next_at).toBe(new Date(1 + BACKOFF_MS).toISOString());
  });
});

describe("authored concurrency", () => {
  it("caps authored jobs separately from reviews", () => {
    const a = (n: number): Target => ({ url: `https://github.com/o/r/pull/${n}`, kind: "authored", head: "h", updated: "u", priority: 60, scope: "authored" });
    const { start } = plan({}, [a(1), a(2), a(3)], 0, () => false, 50, 2);
    expect(start.length).toBe(2);
  });
});

describe("queue CI key", () => {
  const row = (checks: any) => ({ url: "u", status: "queued", relevance: { verdict: "relevant" }, intake: { source: "review-poller", scope: "s" }, live: { headRefOid: "h", updatedAt: "t", checks } });
  it("re-enqueues a held job once CI finishes without a PR update", () => {
    const [pending] = targets([row([{ name: "Pytest", state: "pending" }])], none);
    const r = plan({}, [pending], 0, dead);
    r.start[0].pid = 5;
    r.start[0].exit_code = 0;
    const held = plan(r.queue, [pending], 1, dead).queue;
    expect(held.u.state).toBe("done");
    const [green] = targets([row([{ name: "Pytest", state: "success" }])], none);
    expect(plan(held, [green], 2, dead).start.map((j) => j.url)).toEqual(["u"]);
  });
  it("keys green, red and missing checks distinctly", () => {
    expect(ciKey([{ name: "a", state: "success" }])).toBe("ci:green");
    expect(ciKey([{ name: "b", state: "failure" }, { name: "a", state: "pending" }])).toBe("ci:failure:b,pending");
  });
  it("ignores pending progress and the agent's own approval checks", () => {
    const two = ciKey([{ name: "a", state: "pending" }, { name: "b", state: "pending" }]);
    expect(ciKey([{ name: "a", state: "success" }, { name: "b", state: "pending" }])).toBe(two);
    expect(ciKey([{ name: "a", state: "success" }, { name: "gated", state: "failure" }], Date.now(), [], ["gated"])).toBe("ci:green");
    expect(ciKey(undefined)).toBe("ci:unknown");
  });
  it("drops a review agent that is rate-limited, failed or stuck pending past its timeout", () => {
    const now = Date.parse("2026-12-04T12:00:00Z");
    const cr = (state: string, since: string) => [{ name: "build", state: "success" }, { name: "CodeRabbit", state, since }];
    expect(ciKey(cr("pending", "2026-12-04T11:30:00Z"), now, ["CodeRabbit"])).toBe("ci:pending");
    expect(ciKey(cr("pending", "2026-12-04T10:00:00Z"), now, ["CodeRabbit"])).toBe("ci:green");
    expect(ciKey(cr("failure", "2026-12-04T11:59:00Z"), now, ["CodeRabbit"])).toBe("ci:green");
    expect(ciKey([{ name: "build", state: "pending", since: "2026-01-01T00:00:00Z" }], now, ["CodeRabbit"])).toBe("ci:pending");
    // A status with no time of its own is dated by the PR's updatedAt, so a review agent that never starts times out too.
    const unstarted = normalizeChecks([{ __typename: "StatusContext", context: "CodeRabbit", state: "PENDING" }], "2026-12-04T10:00:00Z");
    expect(ciKey(unstarted, now, ["CodeRabbit"])).toBe("ci:green");
    expect(ciKey(unstarted, Date.parse("2026-12-04T10:30:00Z"), ["CodeRabbit"])).toBe("ci:pending");
  });
});

describe("own writes", () => {
  it("does not re-run a clean review because its own approval bumped updatedAt", () => {
    const t: Target = { url: "u", scope: "s", head: "h", updated: "t1|ci:green", priority: 50 };
    const r = plan({}, [t], 0, dead);
    r.start[0].exit_code = 0;
    const after = plan(r.queue, [{ ...t, updated: "t2|ci:green" }], 1, dead);
    expect(after.start).toEqual([]);
    expect(after.queue.u.state).toBe("done");
    expect(plan(after.queue, [{ ...t, updated: "t3|ci:green" }], 2, dead).start.length).toBe(1);
  });
  it("keeps the budget when its own approval shows up only after the requested run settled", () => {
    const t: Target = { url: "u", scope: "s", head: "h", updated: "2026-12-09T05:00:00Z|ci:green", priority: 50, requested: true };
    const r = plan({}, [t], Date.parse("2026-12-09T05:01:00Z"), dead);
    r.start[0].exit_code = 0;
    const held = plan(r.queue, [t], Date.parse("2026-12-09T05:02:00Z"), dead).queue.u;
    expect([held.state, held.attempts]).toEqual(["waiting", 1]);
    const bumped = plan({ u: held }, [{ ...t, updated: "2026-12-09T05:01:30Z|ci:green" }], Date.parse("2026-12-09T05:03:00Z"), dead).queue.u;
    expect([bumped.attempts, bumped.enqueued_at]).toEqual([1, held.enqueued_at]);
    const other = plan({ u: held }, [{ ...t, updated: "2026-12-09T05:05:00Z|ci:green" }], Date.parse("2026-12-09T05:06:00Z"), dead).queue.u;
    expect(other.enqueued_at).not.toBe(held.enqueued_at);
  });
  it("still re-runs when CI moved during the review", () => {
    const t: Target = { url: "u", scope: "s", head: "h", updated: "t1|ci:pending", priority: 50 };
    const r = plan({}, [t], 0, dead);
    r.start[0].exit_code = 0;
    expect(plan(r.queue, [{ ...t, updated: "t2|ci:green" }], 1, dead).start.length).toBe(1);
  });
});

describe("authored done verdicts", () => {
  it("re-queues a done own PR that is still my turn at the same key, then exhausts", () => {
    const t = { ...T(9), kind: "authored" as const };
    const done: Queue = { [t.url]: { ...t, state: "done", attempts: 1, enqueued_at: "" } };
    expect(plan(done, [t], 0, dead).queue[t.url].state).toBe("waiting");
    expect(plan(done, [], 0, dead).queue[t.url]).toBeUndefined();
    const spent: Queue = { [t.url]: { ...t, state: "done", attempts: MAX_ATTEMPTS, enqueued_at: "" } };
    expect(plan(spent, [t], 0, dead).queue[t.url].state).toBe("exhausted");
  });
  it("keeps a done review job done at the same key", () => {
    const done: Queue = { [T(8).url]: { ...T(8), state: "done", attempts: 1, enqueued_at: "" } };
    expect(plan(done, [T(8)], 0, dead).queue[T(8).url].state).toBe("done");
  });
});

describe("usage limit", () => {
  const line = (result: string) => JSON.stringify({ type: "result", is_error: true, api_error_status: 429, result });
  it("parses the reset time in the named zone", () => {
    const now = Date.parse("2026-11-29T01:58:00Z");
    expect(new Date(rateLimitUntil(`x\n${line("You've hit your weekly limit · resets Dec 1 at 10pm (Asia/Tokyo)")}\n`, now)!).toISOString()).toBe("2026-12-01T13:00:00.000Z");
    expect(new Date(rateLimitUntil(line("You've hit your limit · resets 3am (Asia/Tokyo)"), now)!).toISOString()).toBe("2026-11-29T18:00:00.000Z");
  });
  it("falls back without a reset time and ignores other output", () => {
    expect(rateLimitUntil(line("rate limited"), 0)).toBe(RATE_LIMIT_FALLBACK_MS);
    expect(rateLimitUntil(JSON.stringify({ type: "turn.failed", error: { message: "Codex usage limit reached" } }), 0)).toBe(RATE_LIMIT_FALLBACK_MS);
    expect(rateLimitUntil(JSON.stringify({ type: "result", api_error_status: 500 }), 0)).toBeNull();
    expect(rateLimitUntil("", 0)).toBeNull();
  });
  it("retries a rate-limited run at the reset without spending budget", () => {
    const r = plan({}, [T(1)], 0, dead);
    const job = r.queue[T(1).url];
    Object.assign(job, { pid: 9, exit_code: 1, rate_limited_until: new Date(5000).toISOString() });
    const s = plan(r.queue, [T(1)], 1, dead);
    expect(s.start).toEqual([]);
    expect(s.queue[T(1).url]).toMatchObject({ state: "waiting", attempts: 0, next_at: new Date(5000).toISOString() });
    expect(plan(s.queue, [T(1)], 5000, dead).start.length).toBe(1);
  });
  it("ignores another provider's usage limit in interleaved output", () => {
    const codex = JSON.stringify({ type: "turn.failed", error: { message: "Codex usage limit reached" } });
    expect(rateLimitUntil(codex, 0, "claude")).toBeNull();
    expect(rateLimitUntil(line("rate limited"), 0, "codex")).toBeNull();
    expect(rateLimitUntil(codex, 0, "codex")).toBe(RATE_LIMIT_FALLBACK_MS);
  });
  it("holds only the misconfigured provider on exit 78 and refunds the attempt", () => {
    const root = mkdtempSync(join(tmpdir(), "queue-78-scoped-"));
    const { queue } = plan({}, [T(1)], 0, dead);
    Object.assign(queue[T(1).url], { pid: 9, provider: "claude" });
    store.setMap(queuePath(root), queue);
    const before = Date.now();
    recordExit(root, T(1).url, 9, 78);
    const until = providerPausedUntil(root, "claude");
    expect(until).toBeGreaterThanOrEqual(before + CONFIG_PAUSE_MS);
    expect(providerPausedUntil(root, "codex")).toBe(0);
    expect(pausedUntil(root)).toBe(0);
    expect(alerts(root, []).some((a) => a.msg.includes("claude jobs paused (configuration error)"))).toBe(true);
    const s = plan(readQueue(root), [T(1)], before + 1, dead);
    expect(s.queue[T(1).url]).toMatchObject({ state: "waiting", attempts: 0, next_at: new Date(until).toISOString() });
  });
  it("holds all starts on exit 78 without a known provider and refunds the attempt", () => {
    const root = mkdtempSync(join(tmpdir(), "queue-78-"));
    const r = plan({}, [T(1)], 0, dead);
    const job = r.queue[T(1).url];
    job.pid = 9;
    mkdirSync(join(root, "logs"), { recursive: true });
    store.setMap(queuePath(root), r.queue);
    const before = Date.now();
    recordExit(root, T(1).url, 9, 78);
    const until = pausedUntil(root);
    expect(until).toBeGreaterThanOrEqual(before + CONFIG_PAUSE_MS);
    const s = plan(readQueue(root), [T(1)], before + 1, dead);
    expect(s.queue[T(1).url]).toMatchObject({ state: "waiting", attempts: 0 });
  });
  it("isolates authentication failures from tool output and other sessions", () => {
    const source = readFileSync(join(import.meta.dir, "queue.ts"), "utf8");
    const revoked = "gh: Resource protected by organization SAML enforcement";
    const log = [
      { type: "item.completed", item: { type: "command_execution", aggregated_output: source } },
      { type: "result", session_id: "other", result: revoked, is_error: true },
      { type: "result", session_id: "mine", result: "ok", is_error: false },
    ].map(e => JSON.stringify(e)).join("\n");
    const root = mkdtempSync(join(tmpdir(), "queue-source-"));
    const q = plan({}, [T(1)], 0, dead).queue;
    q[T(1).url]!.pid = 9;
    mkdirSync(join(root, "logs/review-poller"), { recursive: true });
    writeFileSync(join(root, "logs/review-poller/worker.log"), source);
    writeWorkerReadiness(root, []);
    store.setMap(queuePath(root), q);
    recordExit(root, T(1).url, 9, 0);
    expect(readWorkerReadiness(root).ready).toBe(true);
    expect(pausedUntil(root)).toBeLessThanOrEqual(Date.now());
    expect(authDiagnostic(source)).toBe("");
    expect(authDiagnostic(log, "mine").trim()).toBe("ok");
    expect(authDiagnostic(log, "other")).toContain(revoked);
    expect(authDiagnostic(JSON.stringify({ type: "turn.failed", error: { message: "ghtkn agent is locked" } }))).toContain("ghtkn agent is locked");
  });
  it("pauses when the write token lost its SAML grant, even on a clean exit", () => {
    const root = mkdtempSync(join(tmpdir(), "queue-saml-"));
    const r = plan({}, [T(1)], 0, dead);
    r.queue[T(1).url].pid = 9;
    mkdirSync(join(root, "logs/review-poller"), { recursive: true });
    writeFileSync(join(root, "logs/review-poller/worker.log"), "gh: Resource protected by organization SAML enforcement. Your token's access was revoked.\n");
    store.setMap(queuePath(root), r.queue);
    const before = Date.now();
    recordExit(root, T(1).url, 9, 0);
    expect(pausedUntil(root)).toBeGreaterThanOrEqual(before + CONFIG_PAUSE_MS);
  });
  it("waits out a GitHub rate limit host-wide on a clean exit, without resuming or spending an attempt", () => {
    const root = mkdtempSync(join(tmpdir(), "queue-ghrate-"));
    const r = plan({}, [T(1)], 0, dead);
    Object.assign(r.queue[T(1).url], { pid: 9, session_id: "s1" });
    mkdirSync(join(root, "logs/review-poller"), { recursive: true });
    writeFileSync(join(root, "logs/review-poller/worker.log"), JSON.stringify({ type: "result", session_id: "s1", result: "レビューを書けませんでした。`API rate limit exceeded` のため止めました。" }) + "\n");
    store.setMap(queuePath(root), r.queue);
    const before = Date.now();
    recordExit(root, T(1).url, 9, 0);
    expect(pausedUntil(root)).toBeGreaterThanOrEqual(before + GH_RATE_PAUSE_MS);
    const job = readQueue(root)[T(1).url]!;
    expect(job.nudged).toBeFalsy();
    const s = plan(readQueue(root), [T(1)], before + 1, dead);
    expect(s.start).toEqual([]);
    expect(s.queue[T(1).url]).toMatchObject({ state: "waiting", attempts: 0 });
  });
  it("pauses only the runner whose account hit its usage limit", () => {
    const root = mkdtempSync(join(tmpdir(), "queue-429-"));
    const r = plan({}, [T(1)], 0, dead);
    Object.assign(r.queue[T(1).url], { pid: 9, provider: "claude" });
    mkdirSync(join(root, "logs/review-poller"), { recursive: true });
    writeFileSync(join(root, "logs/review-poller/worker.log"), JSON.stringify({ type: "result", api_error_status: 429, result: "You've hit your weekly limit · resets Dec 20 at 9am (Asia/Tokyo)" }) + "\n");
    store.setMap(queuePath(root), r.queue);
    recordExit(root, T(1).url, 9, 1);
    expect(providerPausedUntil(root, "claude")).toBeGreaterThan(Date.now());
    expect(providerPausedUntil(root, "codex")).toBe(0);
    expect(pausedUntil(root)).toBe(0);
  });
  it("ignores a legacy host-wide usage-limit pause", () => {
    const root = mkdtempSync(join(tmpdir(), "queue-legacy-"));
    store.setDoc(rateLimitPath(root), { until: new Date(Date.now() + 3600_000).toISOString(), reason: "provider_rate_limit" });
    expect(pausedUntil(root)).toBe(0);
    store.setDoc(providerPausePath(root, "codex"), { until: "bad" });
    expect(providerPausedUntil(root, "codex")).toBe(0);
  });
  it("starts nothing while paused", () => {
    expect(plan({}, [T(1)], 0, dead, 0).start).toEqual([]);
  });
});

describe("concurrency", () => {
  it("reads config.toml concurrency and falls back to 50", () => {
    expect(concurrency({ concurrency: 100 })).toBe(100);
    expect(concurrency({})).toBe(50);
    expect(concurrency({ concurrency: 0 })).toBe(50);
    expect(concurrency({ concurrency: "100" })).toBe(50);
  });
});

describe("wait ending", () => {
  const t = { url: "u", kind: "task" as const, scope: "respond", head: "h", updated: "x", priority: 1 };
  test("a wait ending resumes once right away without spending an attempt", () => {
    const job = { ...t, state: "running" as const, attempts: 1, enqueued_at: "", pid: 9, exit_code: 1, nudge_session: "s", nudged: true };
    const { queue, start } = plan({ u: job }, [t], 0, () => false, 10, 10);
    expect(start.map((j) => j.url)).toEqual(["u"]);
    expect(queue.u!.attempts).toBe(1);
    expect(queue.u!.nudge_session).toBe("s");
  });
  test("resume swaps the prompt and keeps the session", () => {
    expect(resumeArgs(["claude", "-p", "task"], "s", "go")).toEqual(["claude", "--resume", "s", "-p", "go"]);
    expect(resumeArgs(["/opt/homebrew/bin/codex", "exec", "--json", "task"], "s", "go")).toEqual(["/opt/homebrew/bin/codex", "exec", "--disable", "apps", "--json", "resume", "s", "go"]);
  });
});

describe("an own PR run that stops with its work left", () => {
  const t = { url: "https://github.com/acme/app/pull/1", kind: "authored" as const, scope: "authored-re_request", head: "h", updated: "x", priority: 1 };
  const end = (root: string, text: string, over = {}) => {
    const session_id = "s1";
    store.setMap(queuePath(root), { [t.url]: { ...t, state: "running" as const, attempts: 1, enqueued_at: "", started_at: "2026-01-02T00:00:00Z", pid: 999_999, session_id, ...over } });
    mkdirSync(join(root, "logs/review-poller"), { recursive: true });
    writeFileSync(join(root, "logs/review-poller/worker.log"), text && JSON.stringify({ type: "result", session_id, result: text }) + "\n");
    recordExit(root, t.url, 999_999, 1);
    return plan(readQueue(root), [t], 1, dead);
  };
  it("resumes its session once without spending an attempt, then backs off", () => {
    const root = mkdtempSync(join(tmpdir(), "queue-unfinished-"));
    const first = end(root, "2 comments are unanswered. I have not re-requested the review yet.");
    expect(first.start.map((j) => [j.nudge_session, j.nudge_unfinished])).toEqual([["s1", true]]);
    expect(first.queue[t.url]).toMatchObject({ attempts: 1, nudged: true });
    expect(end(root, "Still not done.", { nudged: true }).start).toEqual([]);
  });
  it("starts over when the worker said nothing or handed its question off", () => {
    const root = mkdtempSync(join(tmpdir(), "queue-unfinished-"));
    expect(end(root, "").start).toEqual([]);
    store.append(join(root, "ai_escalations"), { url: t.url, ref: t.url, reason: "r", at: "2026-01-02T00:01:00Z" });
    end(root, "Handed off.");
    expect(readQueue(root)[t.url]!.escalate).toBe(true);
    expect(readQueue(root)[t.url]!.nudge_session).toBeUndefined();
  });
});

describe("launch failures", () => {
  test("a runner that never executed says nothing about the model tier", () => {
    expect(launchFailed(127)).toBe(true);
    expect(launchFailed(126)).toBe(true);
    expect(launchFailed(1)).toBe(false);
    expect(launchFailed(0)).toBe(false);
    expect(launchFailed(null)).toBe(false);
  });
});

test("review prompt reads the skill from the repo instead of a slash command", () => {
  expect(reviewPrompt("/review-ledger-prs Process once.")).toBe(`Read ${skillRef("skills/review-ledger-prs/SKILL.md")} and follow it. Process once.`);
  expect(reviewPrompt("Process once.")).toBe(`Read ${skillRef("skills/review-ledger-prs/SKILL.md")} and follow it. Process once.`);
});

test("review and authored workers keep follow-ups out of GitHub Issues", () => {
  for (const kind of [undefined, "authored", "task"]) {
    const job = { kind, url: "https://github.com/acme/app/pull/7", scope: "direct", attempts: 1 } as never;
    const prompt = argv("/tmp", job, { worker_command: ["codex", "exec", "Process once."] }).at(-1)!;
    expect(prompt.includes("Do not create GitHub Issues")).toBe(kind !== "task");
  }
});

test("a review is told the absolute path its evidence goes to, which is where record reads it", () => {
  const job = { url: "https://github.com/acme/app/pull/7", scope: "direct", head: "h", updated: "u", priority: 50, state: "running", attempts: 1, enqueued_at: "2026-01-01T00:00:00Z", requested: true } as never;
  expect(argv("/tmp", job, { worker_command: ["codex", "exec", "Process once."] }).at(-1)).toContain(join(STATE_ROOT, "review-artifacts/acme--app--7.json"));
});

describe("cancelled checks", () => {
  it("count as pending, not failed: a run cancelled by an expired environment approval has no verdict", () => {
    const checks = normalizeChecks([{ __typename: "CheckRun", name: "plan", status: "COMPLETED", conclusion: "CANCELLED", completedAt: "2026-12-08T04:37:56Z" }]);
    expect(checks[0].state).toBe("pending");
    expect(ciKey(checks, Date.parse("2026-12-10T00:00:00Z"))).toBe("ci:pending");
  });
});

test("a conflict stands while GitHub recomputes it on the same head", () => {
  const row = (mergeable: string, conflict_head?: string) => ({ conflict_head, live: { mergeable, headRefOid: "h" } });
  expect(conflicting(row("CONFLICTING"))).toBe(true);
  expect(conflicting(row("UNKNOWN", "h"))).toBe(true);
  expect(conflicting(row("UNKNOWN", "old"))).toBe(false);
  expect(conflicting(row("UNKNOWN"))).toBe(false);
  expect(conflicting(row("MERGEABLE", "h"))).toBe(false);
});

describe("a review that ends without a verdict", () => {
  const url = T(1).url;
  const live = (over = {}) => ({ state: "OPEN", isDraft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", headRefOid: "h", baseRefOid: "b", updatedAt: "2026-12-22T00:00:00Z", checks: [], ...over });
  const row = (over = {}) => ({ url, status: "queued", relevance: { verdict: "relevant" }, intake: { scope: "s", head_sha: "h" }, live: live(over) });
  it("is undecided only when the evidence is all the gate misses", () => {
    expect(undecided(row())).toBe(true);
    expect(undecided(row({ mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" }))).toBe(false);
    expect(undecided(row({ checks: [{ name: "build", state: "pending" }] }))).toBe(false);
    expect(undecided({ ...row(), status: "approved" })).toBe(false);
    expect(undecided(undefined)).toBe(false);
  });
  it("resumes its session once, then settles", () => {
    const root = mkdtempSync(join(tmpdir(), "queue-verdict-"));
    const t = T(1);
    store.setRows(join(root, "pull_requests"), [row()], (r) => r.url);
    const job = { ...t, state: "running" as const, attempts: 1, enqueued_at: "", pid: 999_999, session_id: "s1" };
    store.setMap(queuePath(root), { [url]: job });
    recordExit(root, url, 999_999, 0);
    const first = plan(readQueue(root), [t], 1, dead);
    expect(first.start.map((j) => j.nudge_session)).toEqual(["s1"]);
    expect(first.queue[url]).toMatchObject({ attempts: 1, nudged: true });
    store.setMap(queuePath(root), { [url]: { ...first.queue[url], nudge_session: undefined, pid: 999_998 } });
    recordExit(root, url, 999_998, 0);
    const second = plan(readQueue(root), [t], 2, dead);
    expect(second.start).toEqual([]);
    expect(second.queue[url].state).toBe("done");
  });
});

describe("accessEnv", () => {
  const dir = mkdtempSync(join(tmpdir(), "access-env-"));
  // Bun's realpath fails on a socket. On macOS we can test the path of an
  // existing socket without connecting to it or needing permission to listen.
  const system = process.platform === "darwin" && statSync("/var/run/syslog", { throwIfNoEntry: false })?.isSocket();
  const real = system ? "/var/run" : join(dir, "real"), name = system ? "syslog" : "a.sock";
  if (!system) {
    mkdirSync(real);
    const server = createServer().listen(join(real, name));
    afterAll(() => { server.close(); });
  }
  symlinkSync(real, join(dir, "link"));
  const ssh = { SSH_AUTH_SOCK: join(realpathSync(real), name) }, env = { SSH_AUTH_SOCK: join(dir, "link", name) };
  it("gives the user's own PRs the current agent socket and the write app", () => {
    expect(accessEnv({ kind: "authored" }, { org: "acme" }, env)).toEqual({ ...ssh, GHTKN_APP: "acme/write" });
    expect(accessEnv({ kind: "authored" }, { org: "acme", ghtkn_write_app: "acme/bot" }, env)).toEqual({ ...ssh, GHTKN_APP: "acme/bot" });
  });
  it("gives other pushing jobs the socket only, and read-only jobs nothing", () => {
    expect(accessEnv({ kind: "task" }, { org: "acme" }, env)).toEqual(ssh);
    expect(accessEnv({ editable: true }, { org: "acme" }, env)).toEqual(ssh);
    for (const kind of [undefined, "judge", "triage", "security"] as const) expect(accessEnv({ kind }, { org: "acme" }, env)).toEqual({});
  });
  it("leaves out a socket that is gone", () => expect(accessEnv({ kind: "task" }, {}, { SSH_AUTH_SOCK: join(dir, "gone") })).toEqual({}));
});
