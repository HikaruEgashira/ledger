import { describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checksFor, deploy, propose, readOnly, dreamHold, dreamsPath, guard, internalTerms, leaks, queueGroups, runGroups, transcriptUsage } from "./dream.ts";
import { jobCommand, providerHolds, type Job } from "./queue.ts";
import * as store from "./lib/store.ts";
import { parseLearned, policyFor, readLearnedPolicy } from "./lib/run-budget.ts";
import { select } from "./lib/replay.ts";

const job = (n: number, o: Partial<Job> = {}): Job => ({ url: `https://github.com/example-org/r/pull/${n}`, scope: "s", head: "h", updated: "u", priority: 50, state: "waiting", attempts: 0, enqueued_at: `2026-12-0${n}T00:00:00Z`, ...o });
const claude = ["claude", "-p", "x"], codex = ["codex", "exec", "x"];

describe("a kind that needs a deny list", () => {
  it("runs on the escalate runner when its own cannot enforce one", () => {
    const cfg = { worker_command: codex, worker_commands: { escalate: claude } };
    expect(jobCommand(job(1, { kind: "delivery" }), cfg)).toEqual(claude);
    expect(jobCommand(job(1, { kind: "security" }), cfg)).toEqual(claude);
    expect(jobCommand(job(1), cfg)).toEqual(codex);
    const root = mkdtempSync(join(tmpdir(), "dream-"));
    expect(providerHolds(root, job(1, { kind: "delivery" }), 0, cfg).until.deny_list).toBe(0);
    expect(providerHolds(root, job(1, { kind: "delivery" }), 0, { worker_command: codex }).until.deny_list).toBe(Infinity);
  });
});

describe("facts", () => {
  it("groups waiting work by its hold and marks a kind that never started", () => {
    const runs = [{ event: "start" as const, at: "2026-12-01T00:00:00Z", url: "a" }];
    const g = queueGroups([job(2, { kind: "delivery" }), job(1, { kind: "delivery" }), job(3), job(4, { state: "done" })], runs, (j) => (j.kind ? "deny_list" : null));
    expect(g[0]).toMatchObject({ kind: "delivery", hold: "deny_list", jobs: 2, oldest: "2026-12-01T00:00:00Z", ever_started: false });
    expect(g[1]).toMatchObject({ kind: "review", hold: null, jobs: 1, ever_started: true });
    expect(g).toHaveLength(2);
  });
  it("lists items started repeatedly with their sessions", () => {
    const r = (event: "start" | "exit", url: string, session_id: string, exit_code?: number) => ({ event, at: "2026-12-01T00:00:00Z", url, session_id, exit_code, provider: "codex" });
    const g = runGroups([r("start", "a", "s1"), r("exit", "a", "s1", 1), r("start", "a", "s2"), r("exit", "a", "s2", 0), r("start", "b", "s3")]);
    expect(g.by_runner["review/codex"]).toEqual({ starts: 3, items: 2, exits: 2, failed: 1 });
    expect(g.repeated).toEqual([{ url: "a", starts: 2, sessions: ["s1", "s2"] }]);
  });
  it("tells a refused session from one that worked", () => {
    const user = JSON.stringify({ type: "user", message: { content: "Read /x/skills/sync-tasks/SKILL.md and follow it" } });
    const usage = { output_tokens: 5, cache_creation_input_tokens: 7 };
    const said = JSON.stringify({ type: "assistant", message: { id: "m", model: "opus", usage } });
    expect(transcriptUsage([user, said, said].join("\n"))).toEqual({ caller: "sync-tasks", answered: true, output: 5, cache_write: 7 });
    expect(transcriptUsage([user, JSON.stringify({ type: "assistant", message: { id: "m", model: "<synthetic>", usage } })].join("\n")).answered).toBe(false);
  });
});

describe("the leak scan", () => {
  const terms = internalTerms({ org: "example-org", internal_terms: ["Acme Tool"] },
    [{ repository: "example-org/secret-service", live: { author: { login: "bob-dev" } } }, { repository: "example-org/queue" }], [{ id: "jira:PROJ-1", counterpart: "Carol D" }]);
  it("finds configured words and names the ledger knows", () => {
    expect(leaks("+ fix for Secret-Service by bob-dev, see PROJ-12 (Carol D) in acme tool", terms)).toEqual(["acme tool", "secret-service", "bob-dev", "carol d", "proj"]);
    expect(leaks("+ the queue drains", terms, "the queue")).toEqual([]);
    expect(leaks("+ example-org", terms, "example-org")).toEqual(["example-org"]);
  });
  it("finds ids, addresses and home paths whoever they belong to", () => {
    const id = "C0" + "AB12CD34E", mail = "dave" + "@corp.test", home = "/Users" + "/dave/x";
    expect(leaks(`${id} ${mail} ${home}`, { always: [], seen: [] })).toHaveLength(3);
    expect(leaks("Co-Authored-By: X <[PII:EMAIL]> [PII:EMAIL]", { always: [], seen: [] })).toEqual([]);
  });
  it("reads the added lines and the commit message of a branch", () => {
    const dir = mkdtempSync(join(tmpdir(), "guard-"));
    const git = (...a: string[]) => expect(Bun.spawnSync(["git", "-C", dir, "-c", "user.name=t", "-c", "user.email=[PII:EMAIL]", "-c", "commit.gpgsign=false", ...a]).exitCode).toBe(0);
    git("init", "-q", "-b", "main");
    writeFileSync(join(dir, "a"), "acme tool\n");
    git("add", "."); git("commit", "-q", "-m", "base"); git("branch", "base");
    writeFileSync(join(dir, "a"), "generic\n");
    git("commit", "-qam", "generic words");
    const cfg = { org: "acme", internal_terms: ["acme tool"] };
    expect(guard(dir, dir, cfg, "base")).toEqual([]);
    git("commit", "-q", "--allow-empty", "-m", "for the acme tool");
    expect(guard(dir, dir, cfg, "base")).toEqual(["acme", "acme tool"]);
  });
});

describe("start", () => {
  const cfg = { dream_repo: "alice/ledger", worker_commands: { escalate: claude } };
  it("runs once a night, making up a missed start until morning", () => {
    const root = mkdtempSync(join(tmpdir(), "dream-")), night = Date.parse("2026-12-10T02:10:00Z"), H = 3_600_000;
    expect(dreamHold(root, {}, night)?.reason).toBe("dream_repo is not set");
    expect(dreamHold(root, cfg, night)).toBeNull();
    expect(dreamHold(root, cfg, night + 4 * H)).toBeNull();
    expect(dreamHold(root, cfg, night + 5 * H)?.reason).toBe("daytime");
    expect(dreamHold(root, { ...cfg, timezone: "Asia/Tokyo" }, night)?.reason).toBe("daytime");
    store.append(dreamsPath(root), { at: new Date(night + 4 * H).toISOString() });
    expect(dreamHold(root, cfg, night + 4.5 * H)?.reason).toBe("done tonight");
    expect(dreamHold(root, cfg, night + 24 * H)).toBeNull();
  });
  it("takes GitHub's SSH user for no one's address", () => {
    const none = { always: [], seen: [] };
    expect(leaks("git@github.com:alice/ledger.git", none)).toEqual([]);
    const host = "@github.com", mail = "dave" + "@corp.test";
    for (const text of ["my" + "git" + host, `git${host}munity`, `git${host} ${mail}`]) expect(leaks(text, none)).toHaveLength(1);
  });
  it("leaves the agent no push to GitHub on any runner", () => {
    const dir = mkdtempSync(join(tmpdir(), "push-"));
    Bun.spawnSync(["git", "init", "-q", dir]);
    for (const url of ["https://github.com/alice/ledger.git", "git@github.com:alice/ledger.git"]) {
      const r = Bun.spawnSync(["git", "-C", dir, "push", "--dry-run", url, "HEAD"], { env: { ...process.env, ...readOnly({}) } });
      expect(r.exitCode).not.toBe(0);
      expect(r.stderr.toString()).toContain("disabled");
    }
  });
  it("runs the proofs and the core tests only for changes that can break them", () => {
    const dirs = (...f: string[]) => checksFor(f).map(([d]) => d);
    expect(dirs("app/src/x.ts")).toEqual(["app", "app", "app", "."]);
    expect(dirs("packages/core/src/start.ts")).toEqual(["app", "app", "app", ".", "packages/core", "packages/core", "formal"]);
  });
});

describe("policy replay", () => {
  // Three clean reviews of one unchanged head, 70 minutes apart: only the last one settled it.
  const root = mkdtempSync(join(tmpdir(), "replay-")), t0 = Date.parse("2026-12-10T00:00:00Z"), M = 60_000;
  const at = (m: number) => new Date(t0 + m * M).toISOString();
  store.append(join(root, "runs"), ...[0, 70, 140].flatMap((m) => [
    { event: "start", at: at(m), url: "u", head: "h", updated: "x|ci:green" },
    { event: "exit", at: at(m + 5), url: "u", exit_code: 0, turns: 1 }]));
  it("scores a candidate by what it would have run, settled and delayed", () => {
    const r = propose(root, {}, { review: { unchangedMs: 180 * M } });
    expect(r.current).toMatchObject({ settled: 1, starts: 3 });
    expect(r.candidate.starts).toBeLessThan(3);
    expect(r.candidate.settled).toBe(1);
  });
  it("deploys the best candidate, never one that settles less, and keeps config values fixed", () => {
    propose(root, {}, { review: { unchangedMs: 0 } });
    const d = deploy(root, {}, 0);
    expect(d.deployed?.policy).toEqual({ review: { unchangedMs: 180 * M } });
    expect(readLearnedPolicy(root)).toEqual({ review: { unchangedMs: 180 * M } });
    expect(deploy(root, {}, 0).deployed).toBeUndefined();
    expect(policyFor({ run_unchanged_minutes: 5 }, readLearnedPolicy(root))().unchangedMs).toBe(5 * M);
    const s = { score: 0.5, settled: 2, starts: 1, delay_hours: 0 };
    expect(select(s, [{ policy: {}, score: { ...s, score: 0.9, settled: 1 } }])).toBeNull();
  });
  it("rejects values outside their range", () => {
    for (const bad of [{ review: { burstRunsPerUrl: 0 } }, { review: { pendingHoldMs: 1 } }, { other: {} }, []]) expect(() => parseLearned(bad)).toThrow();
  });
});
