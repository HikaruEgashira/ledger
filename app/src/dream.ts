#!/usr/bin/env bun
// Dreaming, once a night (after Dream-RSI, dream-rsi.com): the day's runs join the history; a strong runner proposes start
// policies, each replayed over that history (lib/replay.ts); the best one, or the current one, is deployed. What no policy
// value can fix it fixes in code: the agent commits to a throwaway clone, and this script tests, scans and publishes it.
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Glob } from "bun";
import { backlogHeld } from "./delivery-work.ts";
import { signature } from "./error-triage.ts";
import { skillRef } from "./lib/extensions.ts";
import { localConfig } from "./lib/org.ts";
import { CODE_ROOT, STATE_ROOT, stateEnv } from "./lib/paths.ts";
import { learnedPolicyPath, parseLearned, POLICY_KINDS, policyFor, readLearnedPolicy, runsPath, runUsage, type LearnedPolicy, type RunRecord } from "./lib/run-budget.ts";
import { replay, select, worlds, type Score } from "./lib/replay.ts";
import { evolve, LEARNED, readLearned, readOutcomes } from "./lib/tiers.ts";
import { runnerFor } from "./lib/runner.ts";
import * as store from "./lib/store.ts";
import { exec } from "./lib/util.ts";
import { oneShot } from "./lib/worker.ts";
import { accessEnv, pausedUntil, pauseProvider, providerPausedUntil, rateLimitUntil, readQueue, startReason, type Job } from "./queue.ts";
import { hourIn, stalled } from "./scheduler.ts";
import { configDir } from "./todos.ts";
import { finalMessage } from "./wait-nudge.ts";

type Row = Record<string, any>;
const DAY = 86_400_000;
export const SKILL = "skills/dream/SKILL.md";
/** The agent never publishes: these stay with publish(), after the tests and the leak scan. */
export const DENIED = ["Bash(git push:*)", "Bash(gh pr create:*)", "Bash(gh pr merge:*)", "Bash(gh issue create:*)", "Bash(gh release:*)", "Bash(gh workflow:*)"];
const HOUR = 3_600_000;
const RUN_MS = 3 * HOUR;
/** A missed start is made up for this many hours after dream_hour. */
const NIGHT_HOURS = 5;

export interface Dream {
  at: string;
  outcome: "merging" | "no_change" | "blocked" | "failed";
  /** What stopped the change, or its PR. */
  detail: string;
  /** The agent's own report. Local only. */
  report: string;
  digest: Row;
  /** Replay scores of the current policy and the deployed one; no `deployed` when none beat it. */
  policy?: { current: Score; candidates: number; deployed?: { policy: LearnedPolicy; score: Score } };
}
export const dreamsPath = (root: string) => join(root, "dreams");

const tally = <T>(list: T[], key: (x: T) => string): Record<string, number> => {
  const m = new Map<string, number>();
  for (const x of list) m.set(key(x), (m.get(key(x)) ?? 0) + 1);
  return Object.fromEntries([...m].sort((a, b) => b[1] - a[1]));
};

/** Waiting and exhausted work by what holds it. `ever_started` false: no job of that kind has run in the recorded history. */
export function queueGroups(jobs: Job[], runs: RunRecord[], reason: (j: Job) => string | null) {
  const started = new Set(runs.filter((r) => r.event === "start").map((r) => r.kind ?? "review"));
  const groups = new Map<string, { kind: string; state: string; hold: string | null; jobs: number; oldest: string; ever_started: boolean; examples: string[] }>();
  for (const j of jobs) {
    if (j.state !== "waiting" && j.state !== "exhausted") continue;
    const kind = j.kind ?? "review", hold = j.state === "waiting" ? reason(j) : null, key = [kind, j.state, hold].join("|");
    const g = groups.get(key) ?? { kind, state: j.state, hold, jobs: 0, oldest: j.enqueued_at, ever_started: started.has(kind), examples: [] };
    g.jobs++;
    if (j.enqueued_at < g.oldest) g.oldest = j.enqueued_at;
    if (g.examples.length < 5) g.examples.push(j.url);
    groups.set(key, g);
  }
  return [...groups.values()].sort((a, b) => b.jobs - a.jobs);
}

/** Runs by kind and runner, and the items started again and again with their sessions. */
export function runGroups(runs: RunRecord[]) {
  const by = new Map<string, { starts: number; items: Set<string>; exits: number; failed: number }>(), items = new Map<string, RunRecord[]>();
  for (const r of runs) {
    const k = `${r.kind ?? "review"}/${r.provider ?? "unknown"}`;
    const g = by.get(k) ?? { starts: 0, items: new Set<string>(), exits: 0, failed: 0 };
    by.set(k, g);
    if (r.event === "exit") { g.exits++; if (r.exit_code !== 0) g.failed++; }
    else { g.starts++; g.items.add(r.url); }
    items.set(r.url, [...(items.get(r.url) ?? []), r]);
  }
  const repeated = [...items].map(([url, rs]) => ({ url, starts: rs.filter((r) => r.event === "start").length, sessions: rs.filter((r) => r.event === "exit").map((r) => r.session_id) }))
    .filter((x) => x.starts > 1).sort((a, b) => b.starts - a.starts).slice(0, 20);
  return { by_runner: Object.fromEntries([...by].map(([k, g]) => [k, { ...g, items: g.items.size }])), repeated };
}

/** One Claude Code transcript: what started it and what it used. No model answer at all means the runner refused it. */
export function transcriptUsage(text: string): { caller: string; answered: boolean; output: number; cache_write: number } {
  let caller = "", output = 0, cache_write = 0, answered = false;
  const seen = new Set<string>();
  for (const line of text.split("\n")) {
    let o: any;
    try { o = JSON.parse(line); } catch { continue; }
    if (!caller && o?.type === "user") {
      const c = o.message?.content, first = typeof c === "string" ? c : (Array.isArray(c) ? c : []).map((x: any) => x?.text ?? "").join(" ");
      caller = /skills\/([\w-]+)\/SKILL\.md/.exec(first)?.[1] ?? "other";
    }
    if (o?.type !== "assistant" || o.message?.model === "<synthetic>") continue;
    answered = true;
    const u = o.message?.usage;
    if (!u || seen.has(o.message.id)) continue;
    seen.add(o.message.id);
    output += u.output_tokens ?? 0;
    cache_write += u.cache_creation_input_tokens ?? 0;
  }
  return { caller: caller || "other", answered, output, cache_write };
}

export function sessionUsage(dir: string, since: number) {
  const out: Record<string, { sessions: number; unanswered: number; output: number; cache_write: number }> = {};
  if (!existsSync(dir)) return out;
  for (const f of new Glob("*.jsonl").scanSync(dir)) {
    const path = join(dir, f);
    if (statSync(path).mtimeMs < since) continue;
    const u = transcriptUsage(readFileSync(path, "utf8")), g = (out[u.caller] ??= { sessions: 0, unanswered: 0, output: 0, cache_write: 0 });
    g.sessions++;
    if (!u.answered) g.unanswered++;
    g.output += u.output;
    g.cache_write += u.cache_write;
  }
  return out;
}
const dreamCommand = (cfg: Row): string[] => cfg.worker_commands?.dream ?? cfg.worker_commands?.escalate ?? cfg.worker_command ?? [];
const transcripts = (cfg: Row) => join(configDir(dreamCommand(cfg)), "projects", CODE_ROOT.replace(/[^a-zA-Z0-9]/g, "-"));

export function digest(root: string, cfg: Row, now: number, since: number): Row {
  const all = store.rows<RunRecord>(runsPath(root)), recent = all.filter((r) => now - Date.parse(r.at) < DAY);
  const jobs = Object.values(readQueue(root)), rows = store.rows<Row>(join(root, "pull_requests"));
  const reason = startReason(root, cfg, now, recent, backlogHeld(recent, now, jobs.filter((j) => j.kind === "delivery")));
  return {
    since: new Date(since).toISOString(),
    queue: queueGroups(jobs, all, (j) => reason(j, j.trigger)),
    runs: runGroups(all.filter((r) => Date.parse(r.at) >= since)),
    claude_sessions: { dir: transcripts(cfg), by_caller: sessionUsage(transcripts(cfg), since) },
    codex_sessions: { dir: join(process.env.CODEX_HOME || join(homedir(), ".codex"), "sessions") },
    stalled_jobs: stalled(root, cfg, now),
    ledger_status: tally(rows, (r) => String(r.status)),
    ledger_errors: tally(rows.filter((r) => r.last_error), (r) => signature(String(r.last_error))),
    policy: { learned: readLearnedPolicy(root), in_force: Object.fromEntries(POLICY_KINDS.map((k) => [k, policyFor(cfg, readLearnedPolicy(root))(k)])), replay: replay(worlds(all), policyFor(cfg, readLearnedPolicy(root))) },
    tasks: tally(store.rows<Row>(join(root, "tasks")).filter((t) => t.ball !== "done"), (t) => `${t.source}/${t.ball}`),
  };
}

interface Candidate { at: string; policy: LearnedPolicy; score: Score }
const candidatesPath = (root: string) => join(root, "dream_candidates");
const history = (root: string) => worlds(store.rows<RunRecord>(runsPath(root)));
/** Scores a proposed policy beside the current one and keeps it as a candidate of this dream. */
export function propose(root: string, cfg: Row, input: unknown, now = Date.now()): { current: Score; candidate: Score } {
  const policy = parseLearned(input), past = history(root);
  const candidate = replay(past, policyFor(cfg, policy));
  store.append(candidatesPath(root), { at: new Date(now).toISOString(), policy, score: candidate } satisfies Candidate);
  return { current: replay(past, policyFor(cfg, readLearnedPolicy(root))), candidate };
}
/** Deploys the best policy proposed since `since`. Scores are taken again here: a stored score is only the agent's feedback. */
export function deploy(root: string, cfg: Row, since: number, now = Date.now()): NonNullable<Dream["policy"]> {
  const past = history(root), before = readLearnedPolicy(root), current = replay(past, policyFor(cfg, before));
  const proposed = store.rows<Candidate>(candidatesPath(root)).filter((c) => Date.parse(c.at) >= since)
    .map(({ policy }) => ({ policy, score: replay(past, policyFor(cfg, parseLearned(policy))) }));
  const best = select(current, proposed);
  if (best) store.setDoc(learnedPolicyPath(root), { policy: best.policy, at: new Date(now).toISOString(), previous: before });
  return { current, candidates: proposed.length, ...(best ? { deployed: best } : {}) };
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const PATTERNS: [string, RegExp][] = [
  ["chat id", /\b[CDGUTW]0[A-Z0-9]{8,}\b/],
  ["email", /(?<![\w.+-])(?!git@github\.com\b)[\w.+-]+@(?!example\.|anthropic\.com|users\.noreply\.github\.com)[\w-]+(?:\.[\w-]+)+/],
  ["home path", /\/(?:Users|home)\/(?!me\b|alice\b|user\b|example\b)[a-z][\w-]*/],
];
/** Names this host works with. `always` are blocked wherever they appear; `seen` unless the public tree already says them. */
export function internalTerms(cfg: Row, rows: Row[], tasks: Row[]): { always: string[]; seen: string[] } {
  const seen = new Set<string>();
  const add = (v: unknown) => { if (typeof v === "string" && v.trim().length >= 3) seen.add(v.trim().toLowerCase()); };
  for (const r of rows) {
    for (const part of String(r.repository ?? "").split("/")) add(part);
    add(r.live?.author?.login);
  }
  for (const t of tasks) {
    add(t.counterpart);
    add(/^jira:([A-Z][A-Z0-9]+)-\d/.exec(String(t.id ?? ""))?.[1]);
  }
  const extra: unknown[] = Array.isArray(cfg.internal_terms) ? cfg.internal_terms : [];
  return { always: [cfg.org, ...extra].filter((x): x is string => typeof x === "string" && !!x).map((x) => x.toLowerCase()), seen: [...seen] };
}
const mentions = (text: string, term: string) => new RegExp(`(?<![a-z0-9])${esc(term)}(?![a-z0-9])`).test(text);
/** Everything in `text` that must not reach a public repository. */
export function leaks(text: string, terms: { always: string[]; seen: string[] }, published = ""): string[] {
  const low = text.toLowerCase(), pub = published.toLowerCase();
  return [
    ...terms.always.filter((t) => mentions(low, t)),
    ...terms.seen.filter((t) => mentions(low, t) && !mentions(pub, t)),
    ...PATTERNS.flatMap(([name, re]) => { const m = re.exec(text); return m ? [`${name}: ${m[0]}`] : []; }),
  ];
}

const git = (dir: string, ...a: string[]) => {
  const r = Bun.spawnSync(["git", "-C", dir, ...a], { stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${a[0]}: ${r.stderr.toString().trim()}`);
  return r.stdout.toString().trim();
};
/** Scans what a push of HEAD would publish: added lines, file names and commit messages. */
export function guard(dir: string, root = STATE_ROOT, cfg: Row = localConfig(), base = "origin/main"): string[] {
  const added = git(dir, "diff", "--no-color", `${base}...HEAD`).split("\n").filter((l) => l.startsWith("+")).join("\n");
  const published = [git(dir, "ls-tree", "-r", "--name-only", base), git(dir, "grep", "-hI", "", base)].join("\n");
  const terms = internalTerms(cfg, store.rows(join(root, "pull_requests")), store.rows(join(root, "tasks")));
  return leaks(`${added}\n${git(dir, "log", "--format=%B", `${base}..HEAD`)}`, terms, published);
}

/** The checks for the paths a change touches; the repository's required check is a record of them, so they run here. */
export function checksFor(files: string[]): [string, string[]][] {
  const touches = (...p: string[]) => files.some((f) => p.some((x) => f.startsWith(x)));
  const bun = process.execPath;
  return [
    ["app", [bun, "install", "--frozen-lockfile"]],
    ["app", [bun, "run", "typecheck"]],
    ["app", [bun, "run", "test"]],
    [".", ["scripts/check-host-neutral.sh"]],
    ...(touches("packages/core/") ? [["packages/core", ["npm", "ci"]], ["packages/core", ["npm", "test"]]] as [string, string[]][] : []),
    ...(touches("formal/", "packages/core/src/") ? [["formal", ["./check.sh"]]] as [string, string[]][] : []),
  ];
}

type Published = Pick<Dream, "outcome" | "detail">;
function publish(dir: string, repo: string, branch: string, cfg: Row, env: Record<string, string | undefined>): Published {
  if (git(dir, "rev-parse", "HEAD") === git(dir, "rev-parse", "origin/main")) return { outcome: "no_change", detail: "" };
  const blocked = (detail: string): Published => ({ outcome: "blocked", detail });
  if (git(dir, "status", "--porcelain")) return blocked("uncommitted changes left in the clone");
  const files = git(dir, "diff", "--name-only", "origin/main...HEAD").split("\n");
  if (files.some((f) => f.startsWith(".github/workflows/"))) return blocked("workflow changes are published by a person");
  const found = guard(dir, STATE_ROOT, cfg);
  if (found.length) return blocked(`internal terms: ${found.join(", ")}`);
  // The clone is its own store here: the live one must not reach the tests.
  const clean = { ...env, LEDGER_STATE_DIR: undefined, LEDGER_JOB: undefined };
  for (const [cwd, cmd] of checksFor(files)) {
    const r = Bun.spawnSync(["/bin/sh", "-c", 'exec "$@"', "sh", ...cmd], { cwd: join(dir, cwd), env: clean, stdio: ["ignore", "pipe", "pipe"] });
    if (r.exitCode !== 0) return blocked(`${cmd.slice(-2).join(" ")}: ${(r.stdout.toString() + r.stderr.toString()).slice(-1500)}`);
  }
  const title = git(dir, "log", "-1", "--format=%s"), body = git(dir, "log", "-1", "--format=%b");
  const record = ".github/local-runs/quality";
  const must = (cmd: string[]) => {
    const r = Bun.spawnSync(["/bin/sh", "-c", 'exec "$@"', "sh", ...cmd], { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] });
    if (r.exitCode !== 0) throw new Error(`${cmd.slice(0, 3).join(" ")}: ${r.stderr.toString().trim().slice(-500)}`);
    return r.stdout.toString().trim();
  };
  if (existsSync(join(dir, record))) {
    must(["treewitness", "--revision", "HEAD", "--output", record]);
    must(["git", "commit", "-q", "-m", "Record checks for the tested tree", "--", record]);
  }
  must(["git", "push", "-q", `https://github.com/${repo}.git`, `HEAD:refs/heads/${branch}`]);
  const gh = typeof cfg.gh_path === "string" ? cfg.gh_path : "gh";
  const url = must([gh, "pr", "create", "-R", repo, "--head", branch, "--base", "main", "--title", title, "--body", body || title]).split("\n").at(-1)!;
  must([gh, "pr", "merge", url, "--squash", "--auto"]);
  return { outcome: "merging", detail: url };
}

/** Why no dream may start now, or null. */
export function dreamHold(root: string, cfg: Row, now: number): { reason: string; until?: string } | null {
  if (typeof cfg.dream_repo !== "string" || !cfg.dream_repo) return { reason: "dream_repo is not set" };
  const start = Number.isInteger(cfg.dream_hour) ? cfg.dream_hour : 2;
  if ((hourIn(now, cfg.timezone || "UTC") - start + 24) % 24 >= NIGHT_HOURS) return { reason: "daytime" };
  const last = Math.max(0, ...store.rows<Dream>(dreamsPath(root)).map((d) => Date.parse(d.at)));
  if (now - last < (24 - NIGHT_HOURS) * HOUR) return { reason: "done tonight" };
  const command = dreamCommand(cfg);
  if (!command.length) return { reason: "no runner" };
  const until = Math.max(pausedUntil(root), providerPausedUntil(root, runnerFor(command).name));
  return until > now ? { reason: "provider_pause", until: new Date(until).toISOString() } : null;
}

const GITHUB = ["https://github.com/", "git@github.com:", "ssh://git@github.com/"];
/** What keeps the agent from publishing on a runner with no deny list too: no git push reaches GitHub, and gh gets the read app. */
export const readOnly = (cfg: Row): Record<string, string> => ({
  GIT_CONFIG_COUNT: String(GITHUB.length),
  ...Object.fromEntries(GITHUB.flatMap((url, i) => [[`GIT_CONFIG_KEY_${i}`, "url.disabled://published-by-dream/.pushInsteadOf"], [`GIT_CONFIG_VALUE_${i}`, url]])),
  ...(typeof cfg.ghtkn_read_app === "string" ? { GHTKN_APP: cfg.ghtkn_read_app } : {}),
});

async function dream(root: string, cfg: Row, now = Date.now()): Promise<void> {
  const say = (event: string, o: Row = {}) => console.log(JSON.stringify({ event, at: new Date().toISOString(), ...o }));
  // Model tiers need no dream: they move on recorded outcomes alone.
  const { learned, changes } = evolve(readOutcomes(), readLearned());
  store.setDoc(LEARNED, learned);
  if (changes.length) say("TIERS_CHANGED", { changes });
  const hold = dreamHold(root, cfg, now);
  if (hold) return say("DREAM_HELD", hold);
  const past = store.rows<Dream>(dreamsPath(root)), since = past.length ? Date.parse(past.at(-1)!.at) : now - DAY;
  const facts = digest(root, cfg, now, since);
  const stamp = new Date(now).toISOString().replace(/\D/g, "").slice(0, 12), branch = `dream/${stamp}`;
  const dir = join(root, "respond-workspaces", `dream-${stamp}`), command = dreamCommand(cfg), runner = runnerFor(command);
  const ssh = accessEnv({ kind: "task" }, cfg).SSH_AUTH_SOCK;
  const marks = { LEDGER_JOB: "1", ...stateEnv(root), ...(ssh ? { SSH_AUTH_SOCK: ssh } : {}) };
  const agentMarks = { ...marks, ...readOnly(cfg) };
  const env: Record<string, string | undefined> = { ...process.env, ...marks };
  // Only the publisher holds the write app.
  // launchd's PATH lacks a tool manager's directory, where the publishing tools may live.
  const path = [process.env.PATH, ...(Array.isArray(cfg.dream_path) ? cfg.dream_path : [])].filter(Boolean).join(":");
  const writer = { ...env, PATH: path, ...(typeof cfg.dream_app === "string" ? { GHTKN_APP: cfg.dream_app } : {}) };
  let policy: Dream["policy"];
  const save = (p: Published, report: string) => {
    store.append(dreamsPath(root), { at: new Date(now).toISOString(), ...p, report, digest: facts, policy } satisfies Dream);
    say("DREAM_DONE", p);
  };
  try {
    mkdirSync(join(root, "respond-workspaces"), { recursive: true });
    const cloned = exec(["git", "clone", "-q", `https://github.com/${cfg.dream_repo}.git`, dir]);
    if (cloned.code !== 0) throw new Error(`clone: ${cloned.stderr.trim()}`);
    git(dir, "checkout", "-q", "-b", branch);
    const differs = exec(["diff", "-rq", join(dir, "app/src"), join(CODE_ROOT, "app/src")]).stdout.trim();
    const input = { ...facts, clone: dir, installed_code: CODE_ROOT, not_installed_yet: differs ? differs.split("\n") : [],
      past_dreams: past.slice(-10).map(({ at, outcome, detail, report }) => ({ at, outcome, detail, report })) };
    const prompt = `Read ${skillRef(SKILL)} and follow it exactly once, then exit. Facts since the last dream: ${JSON.stringify(input)}`;
    const run = oneShot(command, prompt), args = runner.shellEnv(runner.deny(run, DENIED) ?? run, agentMarks);
    say("DREAM_STARTED", { branch });
    const p = Bun.spawn(args, { cwd: dir, env: { ...env, ...agentMarks }, stdio: ["ignore", "pipe", "inherit"], timeout: RUN_MS, killSignal: "SIGKILL" });
    const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
    say("DREAM_AGENT_EXIT", { exit_code: code, ...runUsage(out) });
    const limited = code === 0 ? null : rateLimitUntil(out, Date.now(), runner.name);
    // Not a dream: the next hourly start after the reset tries again.
    if (limited) return void (pauseProvider(root, runner.name, limited, "provider_rate_limit"), say("DREAM_HELD", { reason: "provider_pause" }));
    const report = finalMessage(out);
    policy = deploy(root, cfg, now);
    say("DREAM_POLICY", policy);
    save(code === 0 ? publish(dir, cfg.dream_repo, branch, cfg, writer) : { outcome: "failed", detail: `agent exit ${code}` }, report);
  } catch (e) {
    save({ outcome: "failed", detail: (e as Error).message }, "");
    process.exitCode = 1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [cmd = "run", dir = process.cwd()] = process.argv.slice(2);
  const cfg = localConfig();
  if (cmd === "run") await dream(STATE_ROOT, cfg);
  else if (cmd === "digest") console.log(JSON.stringify(digest(STATE_ROOT, cfg, Date.now(), Date.now() - DAY), null, 1));
  else if (cmd === "propose") console.log(JSON.stringify(propose(STATE_ROOT, cfg, JSON.parse(await Bun.stdin.text())), null, 1));
  else if (cmd === "guard") {
    const found = guard(dir, STATE_ROOT, cfg);
    for (const f of found) console.error(`leak: ${f}`);
    process.exitCode = found.length ? 1 : 0;
  } else {
    console.error("usage: dream.ts run | digest | propose < POLICY | guard [CLONE]");
    process.exitCode = 2;
  }
}
