import { productionActions } from "./deliveryctl.ts";
import {taskSnapshot} from "./task-snapshot.ts";
import { quotaHistory } from "./dashboard-metrics.ts";
import { expandPlugins, HOST_PANELS, LOAD_INTERVAL_MS, SAMPLED_PANELS, hostHistory, loadHistory, readHost, sampleLoad, storeLoad, syncHost } from "./host-health.ts";
import { sourceRules } from "./lib/sources.ts";
import { existsSync, statSync } from "node:fs";
import * as store from "./lib/store.ts";
import { join, resolve, sep } from "node:path";
import { CODE_ROOT, STATE_ROOT } from "./lib/paths.ts";
import { parseArgs } from "node:util";
import { readLedger, toCard } from "./ledger.ts";
import { AUTHORED_LEDGER, authoredTargets, closeFailure, decidePending, pendingDecisions, readAuthored, readDecisions, readDispatched, readParked } from "./authored-prs.ts";
import { examples, readHandled, recommendedKey, watch, writeHandled } from "./auto-decide.ts";
import { configuredOrg, localConfig } from "./lib/org.ts";
import { applySso, nextProbeMs, pausePath, probeApps, readWorkerReadiness, SSO_CHECK_MS, ssoApps, writeWorkerReadiness } from "./lib/token-sso.ts";
import { cadenceMs, humanTimes, profile, type Profile } from "./lib/cadence.ts";
import type { Card } from "../webui/dashboard.ts";
import { readLogs } from "./logs.ts";
import { ingestLogs, openDb } from "./db.ts";
import { readThread } from "./threads.ts";
import { CONCURRENCY, pausedUntil, queueByMember, readQueue, tick, whenJudged } from "./queue.ts";
import { githubBudget, LIMITS_UNKNOWN, refreshLimits, stopProbe } from "./lib/github-budget.ts";
import { probeRunners } from "./lib/worker.ts";
import { readSummary } from "./session-summary.ts";
import { tick as tickJobs } from "./scheduler.ts";
import { headOf, restartGate } from "./lib/code-version.ts";
import { healthTick, readHealth, type WorkerHealth } from "./worker-health.ts";
import { configDir, readTodos } from "./todos.ts";
import { nudgeTick } from "./nudge.ts";
import { config as securityConfig, fold as foldSecurity, readEvents as readSecurity, securityTargets, stats as securityStats } from "./security-escalations.ts";
import { decideTask, foldTaskCards, pendingTasks, readTasks, TASK_LEDGER, taskCard, taskCards, taskTargets } from "./tasks.ts";

const db = openDb(STATE_ROOT);
const DIST = resolve(import.meta.dir, "../dist");
const HOSTS = ["127.0.0.1", "localhost", "::1"];
const CSP =
  "default-src 'self'; img-src 'self' https://github.com https://avatars.githubusercontent.com; style-src 'self' 'unsafe-inline'; script-src 'self'";

const { values: args } = parseArgs({
  options: {
    ledger: { type: "string", default: join(STATE_ROOT, "pull_requests") },
    host: { type: "string", default: "127.0.0.1" },
    port: { type: "string", default: "8765" },
    interval: { type: "string", default: "60" },
  },
});
if (!HOSTS.includes(args.host)) throw new Error(`--host must be one of ${HOSTS.join(", ")}`);
if (!(Number(args.interval) >= 30)) throw new Error("--interval must be at least 30 seconds");

// GitHub-polling loops follow when humans write to me (cadence.ts); the queue loop keeps its pace so a mention still starts a worker at once.
const MAX_LOOP_MS = 5 * 60_000;
const LOGS_INTERVAL_MS = 10_000;
let cadence: { at: number; p: Profile; tz: string } | null = null;
const loopMs = () => {
  const base = Math.min(MAX_LOOP_MS, Math.max(60, Number(args.interval)) * 1000);
  try {
    if (!cadence || Date.now() - cadence.at > 60 * 60_000) {
      const cfg = localConfig(join(CODE_ROOT, "config/config.toml"));
      const tz = cfg.timezone || "UTC";
      cadence = { at: Date.now(), tz, p: profile(humanTimes(db, cfg.task_self_authors ?? []), tz) };
    }
    return cadenceMs(cadence.p, Date.now(), cadence.tz, base, MAX_LOOP_MS);
  } catch (e) {
    console.error(`error: cadence: ${(e as Error).message}`);
    return base;
  }
};

const HEADERS = { "Cache-Control": "no-store", "Content-Security-Policy": CSP };
const json = (body: unknown) => Response.json(body, { headers: HEADERS });
const fail = (e: unknown) => new Response((e as Error).message, { status: 500 });

// Child process keeps synchronous gh calls off the HTTP event loop.
async function monitorTick(): Promise<void> {
  try {
    await Bun.spawn([process.execPath, join(CODE_ROOT, "app/src/reviewctl/cli.ts"), "--ledger", args.ledger, "monitor", "--once"], {
      stdio: ["ignore", "inherit", "inherit"],
    }).exited;
  } catch (e) {
    console.error(`error: ${(e as Error).message}`);
  }
}
// Lands PRs whose approval this ledger verified: merge now or enable auto-merge (opt-in: approved_merge = true).
async function mergeTick(): Promise<void> {
  try {
    await Bun.spawn([process.execPath, join(CODE_ROOT, "app/src/reviewctl/cli.ts"), "--ledger", args.ledger, "merge-approved"], {
      // Same write identity that lands own PRs (authored-prs merge).
      env: typeof AUTO_MERGE_APP === "string" && AUTO_MERGE_APP ? { ...process.env, GHTKN_APP: AUTO_MERGE_APP } : process.env,
      stdio: ["ignore", "inherit", "inherit"],
    }).exited;
  } catch (e) {
    console.error(`error: merge-approved: ${(e as Error).message}`);
  }
}
// Approves environment deployment reviews (deployment_environments) on runs for the head this ledger approved.
async function deploymentTick(): Promise<void> {
  const app = localConfig().deployment_app ?? AUTO_MERGE_APP;
  if (typeof app !== "string" || !app) return;
  try {
    await Bun.spawn([process.execPath, join(CODE_ROOT, "app/src/reviewctl/cli.ts"), "--ledger", args.ledger, "approve-deployments"], {
      env: { ...process.env, GHTKN_APP: app },
      stdio: ["ignore", "inherit", "inherit"],
    }).exited;
  } catch (e) {
    console.error(`error: approve-deployments: ${(e as Error).message}`);
  }
}
// Advances merged rows: completes not_applicable deliveries and records GitHub Actions releases.
async function deliveryTick(): Promise<void> {
  try {
    await Bun.spawn([process.execPath, join(CODE_ROOT, "app/src/deliveryctl.ts"), "--ledger", args.ledger, "due", "--auto"], {
      stdio: ["ignore", "ignore", "inherit"],
    }).exited;
  } catch (e) {
    console.error(`error: delivery: ${(e as Error).message}`);
  }
}
// Inbound security escalations (config security_escalations): ingest and claim in a child, ahead of everything else each pass.
async function securityTick(): Promise<void> {
  if (!securityConfig()) return;
  try {
    await Bun.spawn([process.execPath, join(CODE_ROOT, "app/src/security-escalations.ts"), "sync"], { stdio: ["ignore", "inherit", "inherit"] }).exited;
  } catch (e) {
    console.error(`error: security sync: ${(e as Error).message}`);
  }
}
// Enabling GitHub auto-merge on own non-draft PRs is opt-in: set authored_auto_merge_app (a write-capable GHTKN app) in config.toml.
const AUTO_MERGE_APP: unknown = localConfig().authored_auto_merge_app;
// Responding to own PRs whose ball is with the author is opt-in: authored_respond = true.
const RESPOND = localConfig().authored_respond === true;
// Work-tool inbox (skills/sources): the task-sync job (scheduler.ts) fills the tasks table; the queue runs workers for tasks whose ball is mine.
const TASKS = localConfig().tasks_respond === true;
async function authoredTick(): Promise<void> {
  const script = join(CODE_ROOT, "app/src/authored-prs.ts");
  try {
    const synced = await Bun.spawn([process.execPath, script, "sync"], { stdio: ["ignore", "ignore", "inherit"] }).exited;
    if (synced !== 0 || typeof AUTO_MERGE_APP !== "string" || !AUTO_MERGE_APP) return;
    await Bun.spawn([process.execPath, script, "merge", "--yes"], {
      env: { ...process.env, GHTKN_APP: AUTO_MERGE_APP },
      stdio: ["ignore", "inherit", "inherit"],
    }).exited;
  } catch (e) {
    console.error(`error: authored sync/merge: ${(e as Error).message}`);
  }
}
let syncState: { running: boolean; next_at: number | null } = { running: false, next_at: null };
let wakeSync: (() => void) | null = null;
async function authoredLoop() {
  for (;;) {
    const enabled = configuredOrg() && Bun.which("gh");
    if (enabled) {
      syncState = { running: true, next_at: null };
      await authoredTick();
    }
    const ms = loopMs();
    syncState = { running: false, next_at: enabled ? Date.now() + ms : null };
    await new Promise<void>((done) => {
      const t = setTimeout(done, ms);
      wakeSync = () => (clearTimeout(t), done());
    });
    wakeSync = null;
  }
}
// After a human answer, watch for more; QUIET_MS after the latest one, auto-answer similar pending questions in a child.
// A newly dispatched question carrying a recommendation also triggers a run, so it never waits for an unrelated human answer.
async function autoDecideLoop() {
  let recommended = "";
  for (;;) {
    try {
      const w = watch(examples().last, readHandled(), Date.now());
      const rec = recommendedKey();
      if (w.state === "due" || (rec && rec !== recommended)) {
        recommended = rec;
        if (w.state === "due") writeHandled(AUTHORED_LEDGER, w.last);
        await Bun.spawn([process.execPath, join(CODE_ROOT, "app/src/auto-decide.ts")], { stdio: ["ignore", "inherit", "inherit"] }).exited;
      }
    } catch (e) {
      console.error(`error: auto-decide: ${(e as Error).message}`);
    }
    await Bun.sleep(30_000);
  }
}
process.on("exit", stopProbe);
for (const [signal, code] of [["SIGTERM", 143], ["SIGINT", 130]] as const) process.on(signal, () => process.exit(code));
// Dispatch runs on its own cadence so a slow ledger sync never delays starting workers.
// Consecutive failures mean a broken process (e.g. EBADF); exit so launchd KeepAlive restarts it.
const MAX_TICK_FAILURES = 5;
async function queueLoop() {
  let failures = 0;
  const restart = restartGate(CODE_ROOT, headOf(CODE_ROOT), console.error);
  for (;;) {
    if (restart()) {
      console.log("checkout moved to a new commit; exiting for restart");
      process.exit(0);
    }
    try {
      await refreshLimits(localConfig(join(CODE_ROOT, "config/config.toml")).gh_path);
      tick(STATE_ROOT, readLedger(args.ledger), Date.now(), RESPOND ? authoredTargets(readAuthored(), readDispatched(), readDecisions(), readParked()) : [], TASKS ? taskTargets(readTasks()) : [], securityTargets(), CODE_ROOT);
      failures = 0;
    } catch (e) {
      console.error(`error: queue tick: ${(e as Error).message}`);
      if (++failures >= MAX_TICK_FAILURES) {
        console.error(`fatal: queue tick failed ${failures} times in a row; exiting for restart`);
        process.exit(1);
      }
    }
    await new Promise<void>((done) => {
      const t = setTimeout(done, 15_000);
      whenJudged(() => (clearTimeout(t), done()));
    });
  }
}
// Worker health: a failure streak of the agent runner shows a dashboard banner; credentials are the runner's concern.
let health: WorkerHealth = readHealth(join(STATE_ROOT, "worker_health"));
function healthCheck() {
  try {
    const r = healthTick(STATE_ROOT);
    health = r.state;
    if (r.transition) console.error(JSON.stringify(r.transition));
  } catch (e) {
    console.error(`error: worker health: ${(e as Error).message}`);
  }
}
// ghtkn apps that lost the org's SAML grant fail every worker the same way: pause starts until re-authorized.
async function ssoLoop() {
  for (;;) {
    let wait = SSO_CHECK_MS;
    const cfg = localConfig(join(CODE_ROOT, "config/config.toml"));
    const o = configuredOrg();
    if (o) {
      try {
        const exec = async (cmd: string[], env: Record<string, string | undefined>) => {
          const p = Bun.spawn(cmd, { cwd: CODE_ROOT, env, stdout: "pipe", stderr: "pipe", timeout: 60_000 });
          const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
          return { code, out: out + err };
        };
        const now = Date.now();
        const probe = await probeApps(ssoApps(cfg, o), o, exec, cfg.gh_path ?? "gh");
        const changed = probe.unavailable.length ? null : applySso(pausePath(STATE_ROOT), probe.revoked, now);
        if (changed === "paused") console.error(JSON.stringify({ event: "TOKEN_SSO_REVOKED", apps: probe.revoked }));
        if (changed === "resumed") console.log(JSON.stringify({ event: "TOKEN_SSO_RESTORED" }));
        const blockers = [
          ...(probe.revoked.length ? [`ghtkn SSO revoked: ${probe.revoked.join(",")}`] : []),
          ...(probe.unavailable.length ? [`ghtkn unavailable: ${probe.unavailable.join(",")}`] : []),
        ];
        const runners = await probeRunners(cfg, (cmd) => exec(cmd, process.env));
        await refreshLimits(cfg.gh_path);
        const budget = githubBudget(0, Date.now(), cfg);
        if (budget.starts === 0) blockers.push(budget.reason ?? LIMITS_UNKNOWN);
        wait = nextProbeMs(probe, budget.reason === LIMITS_UNKNOWN);
        if (pausedUntil(STATE_ROOT) > now) blockers.push("worker rate limit active");
        const { previous, current } = writeWorkerReadiness(STATE_ROOT, blockers, now, runners);
        if (previous.ready !== current.ready) console.log(JSON.stringify({ event: current.ready ? "WORKER_READINESS_READY" : "WORKER_READINESS_BLOCKED", blockers: current.blockers }));
      } catch (e) {
        writeWorkerReadiness(STATE_ROOT, [`preflight failed: ${(e as Error).message}`]);
        console.error(`error: sso check: ${(e as Error).message}`);
      }
    } else {
      writeWorkerReadiness(STATE_ROOT, ["GitHub organization is not configured"]);
    }
    await Bun.sleep(wait);
  }
}
// Keep a single delivery pass in flight without delaying security or merge on Git fetches.
async function deliveryLoop() {
  for (;;) {
    await deliveryTick();
    await Bun.sleep(loopMs());
  }
}
// Sampled apart from loop(): its passes take up to half an hour, which left holes in the charts.
async function loadLoop() {
  if (process.platform !== "darwin" || !SAMPLED_PANELS.some(id => enabledPlugins.has(id))) return;
  for (;;) {
    try { storeLoad(db, sampleLoad()); } catch (e) { console.error("host load:", e); }
    await Bun.sleep(LOAD_INTERVAL_MS);
  }
}
// ingestLogs gives up at once while another process writes; the next pass resumes from the same offset.
async function logsLoop() {
  for (;;) {
    try {
      ingestLogs(db, STATE_ROOT);
    } catch (e) {
      if (!(e as Error).message.includes("database is locked")) console.error(`error: db ingest: ${(e as Error).message}`);
    }
    await Bun.sleep(LOGS_INTERVAL_MS);
  }
}
async function loop() {
  for (;;) {
    healthCheck();
    if (process.platform === "darwin") {
      try { syncHost(readHost()); } catch (e) { console.error("host audit:", e); }
    }
    await securityTick();
    await monitorTick();
    await mergeTick();
    await deploymentTick();
    try {
      for (const u of nudgeTick(readLedger(args.ledger))) console.log(`nudged\t${u}`);
    } catch (e) {
      console.error(`error: nudge: ${(e as Error).message}`);
    }
    await Bun.sleep(loopMs());
  }
}

function events(req: Request): Response {
  let seen: number | null = null;
  let sentSync: typeof syncState | null = null;
  let sentHealth: WorkerHealth | null = null;
  let timer: Timer;
  const stream = new ReadableStream({
    start(c) {
      const send = () => {
        const mtime = [args.ledger, AUTHORED_LEDGER, TASK_LEDGER].reduce((m, p) => m + store.mtime(p), 0);
        c.enqueue(mtime !== seen ? "data: changed\n\n" : ": ping\n\n");
        seen = mtime;
        if (syncState !== sentSync) c.enqueue(`event: sync\ndata: ${JSON.stringify(syncState)}\n\n`);
        sentSync = syncState;
        if (health !== sentHealth) c.enqueue(`event: worker\ndata: ${JSON.stringify(health)}\n\n`);
        sentHealth = health;
      };
      // The first message is what loads the page, so it goes out on connect.
      send();
      timer = setInterval(send, 1000);
      req.signal.addEventListener("abort", () => clearInterval(timer));
    },
    cancel: () => clearInterval(timer),
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-store" } });
}

function rows(): Response {
  const queue = queueByMember(readQueue(STATE_ROOT));
  const tag = (url: string) => {
    const j = queue.get(url);
    return j ? { state: j.state, attempts: j.attempts, started_at: j.started_at ?? null, next_at: j.next_at ?? null } : null;
  };
  const ledger = readLedger(args.ledger);
  const actions = new Map(productionActions(ledger).map(a => [a.members[0], a]));
  const review: Card[] = ledger.map(row => ({
    kind: "review", ...toCard(row), queue: tag(row.url), production_action: actions.get(row.url),
  }));
  const decisions = readDecisions();
  const authored: Card[] = readAuthored().map((r) => ({
    kind: "authored",
    url: r.url,
    repository: r.repository,
    pr_number: r.pr_number,
    status: r.status,
    priority: null,
    title: r.title,
    author: r.author,
    action: [r.reason, r.auto_merge ? "auto-merge" : null].filter(Boolean).join(" · ") || null,
    close_failure: closeFailure(r, decisions),
    last_error: null,
    updated_at: r.updated_at,
    added_at: r.created_at,
    approved_at: null,
    changes_requested_at: null,
    merged_at: null,
    completed_at: null,
    queue: tag(r.url),
  }));
  // Linked tasks show once, on their primary's card.
  // A task tied to a PR card (Slack thread asking for a review) folds into that card.
  const taskRows = readTasks();
  const tasks: Card[] = foldTaskCards([...review, ...authored], taskCards(taskRows), taskRows).map(({ id, ...c }) => ({ ...c, queue: tag(id) }));
  const cards = [...review, ...authored, ...tasks];
  const known = new Set(cards.map(c => c.url));
  for (const issue of foldSecurity(readSecurity())) {
    if (known.has(issue.url)) continue;
    const ref = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/issues\/(\d+)$/.exec(issue.url);
    if (!ref) continue;
    cards.push({
      kind: "issue", url: issue.url, repository: ref[1], pr_number: Number(ref[2]),
      title: issue.title, status: issue.status, added_at: issue.opened_at,
      updated_at: issue.closed_at ?? issue.opened_at, completed_at: issue.closed_at ?? null,
      author: null, priority: null, action: null, last_error: null, approved_at: null,
      changes_requested_at: null, merged_at: null, queue: tag(issue.url),
    });
  }
  return json(cards);
}

// Mutations accept only same-origin JSON posts from this dashboard.
function sameOriginPost(req: Request): boolean {
  const origin = req.headers.get("origin");
  return req.method === "POST" && !!req.headers.get("content-type")?.startsWith("application/json") && !!origin && new URL(origin).host === new URL(req.url).host;
}
function forceSync(req: Request): Response {
  if (!sameOriginPost(req)) return new Response("forbidden", { status: 403 });
  wakeSync?.();
  return json(syncState);
}
async function answer(req: Request): Promise<Response> {
  if (!sameOriginPost(req)) return new Response("forbidden", { status: 403 });
  try {
    const { url, head, choice, custom, question_id } = (await req.json()) as { url: string; head: string; choice: string; custom?: boolean; question_id?: string };
    if (!question_id || typeof choice !== "string" || typeof head !== "string" || typeof url !== "string") throw new Error("question is stale");
    if (String(head).startsWith(TASK_HEAD)) return json(decideTask(TASK_LEDGER, String(head).slice(TASK_HEAD.length), String(choice), custom === true, "human", question_id));
    return json(decidePending(AUTHORED_LEDGER, url, head, question_id, choice, custom === true));
  } catch (e) {
    return new Response((e as Error).message, { status: 409 });
  }
}

// Work-tool task questions share the decide tab; their head carries the task id.
const TASK_HEAD = "task:";
function taskDecisions() {
  const rows = readTasks();
  const byId = new Map(rows.map((r) => [r.id, r]));
  return pendingTasks(rows).map((t) => {
    const c = taskCard(byId.get(t.id)!);
    return { url: t.url, repository: c.repository, pr_number: c.pr_number, title: t.title, reason: t.axis, head: TASK_HEAD + t.id, question_id: t.question_id, question: t.question, options: t.options, asked_at: byId.get(t.id)!.synced_at, held: t.held };
  });
}

async function answerTask(req: Request): Promise<Response> {
  const origin = req.headers.get("origin");
  if (req.method !== "POST" || !req.headers.get("content-type")?.startsWith("application/json") || !origin || new URL(origin).host !== new URL(req.url).host)
    return new Response("forbidden", { status: 403 });
  try {
    const { id, choice, custom, question_id } = (await req.json()) as { id: string; choice: string; custom?: boolean; question_id?: string };
    if (!question_id) throw new Error("question is stale");
    return json(decideTask(TASK_LEDGER, String(id), String(choice), custom === true, "human", question_id));
  } catch (e) {
    return new Response((e as Error).message, { status: 409 });
  }
}

// Bot logins ("app[bot]") have no github.com/<login>.png; resolve the real avatar_url once and redirect.
const avatars = new Map<string, string>();
async function avatarUrl(login: string): Promise<string> {
  const hit = avatars.get(login);
  if (hit) return hit;
  let url = `https://github.com/${encodeURIComponent(login)}.png`;
  if (/^[A-Za-z0-9-]+(\[bot\])?$/.test(login)) {
    const p = Bun.spawn(["gh", "api", `users/${login}`, "--jq", ".avatar_url"], { stdin: "ignore", stderr: "ignore", timeout: 20_000 });
    const out = (await new Response(p.stdout).text()).trim();
    if ((await p.exited) === 0 && out.startsWith("https://avatars.githubusercontent.com/")) url = out;
  }
  avatars.set(login, url);
  return url;
}

async function asset(pathname: string): Promise<Response> {
  const path = resolve(DIST, "." + (pathname === "/" ? "/index.html" : pathname));
  const file = Bun.file(path);
  if (!path.startsWith(DIST + sep) || !(await file.exists())) return new Response(null, { status: 404 });
  return new Response(file, { headers: HEADERS });
}

// Another instance already holds the port (launchd KeepAlive + manual start): wait for it instead of crash-looping.
for (let logged = false; ; ) {
  const probe = await fetch(`http://${args.host}:${args.port}/api/queue`).catch(() => null);
  if (!probe) break;
  if (!logged) console.error(`port ${args.port} is already served; waiting for it to be released`);
  logged = true;
  await Bun.sleep(60_000);
}
const enabledPlugins = new Set<string>(["ledger-flow", "task-counts", "task-age", ...expandPlugins((localConfig().dashboard_plugins ?? []).map((id: string) => id.replace(/^issue-/, "task-")))]);
function pluginRoute(req: Request, ids: string[], load: () => unknown) {
  if (!HOSTS.includes(new URL(req.url).hostname) || req.headers.get("sec-fetch-site") === "cross-site" ||
      !ids.some(id => enabledPlugins.has(id))) return new Response(null, {status: 403});
  return Promise.resolve(load()).then(json).catch(fail);
}
Bun.serve({
  hostname: args.host,
  port: Number(args.port),
  idleTimeout: 0,
  routes: {
    "/api/dashboard-plugins": () => json([...enabledPlugins]),
    "/api/task-metrics": req => pluginRoute(req, ["task-counts", "task-age", "task-first-p90"], () => taskSnapshot()),
    "/api/quota-history": req => pluginRoute(req, ["quota-7d", "quota-5h"], async () => (await quotaHistory()).map(row => {
      const { time, weekly, short } = row as {time: number; weekly: number|null; short: number|null};
      return { time, weekly: enabledPlugins.has("quota-7d") ? weekly : null, short: enabledPlugins.has("quota-5h") ? short : null };
    })),
    "/api/host-history": req => pluginRoute(req, HOST_PANELS, () => {
      const hours = Number(new URL(req.url).searchParams.get("hours") ?? 24);
      if (process.platform !== "darwin" || ![1,6,24,168].includes(hours)) return {rows: [], top: []};
      const load = loadHistory(db, hours);
      return {rows: [...hostHistory(hours), ...load.rows].sort((a, b) => a.time! - b.time!), top: load.top};
    }),
    "/api/rows": () => { try { return rows(); } catch (e) { return fail(e); } },
    "/api/summary": (req) => json(readSummary(STATE_ROOT, new URL(req.url).searchParams.get("url") ?? "")),
    "/api/thread": (req) => json(readThread(db, new URL(req.url).searchParams.get("url") ?? "")),
    "/api/todos": (req) => {
      const sid = readQueue(STATE_ROOT)[new URL(req.url).searchParams.get("url") ?? ""]?.session_id;
      return json(sid ? readTodos(configDir(localConfig(join(CODE_ROOT, "config/config.toml")).worker_command), sid) : []);
    },
    "/api/security": () => { try { const all = foldSecurity(readSecurity()); return json({ stats: securityStats(all), escalations: all }); } catch (e) { return fail(e); } },
    "/api/queue": () => json({ limit: CONCURRENCY, jobs: Object.values(readQueue(STATE_ROOT)) }),
    "/api/logs": () => { try { return json(readLogs(STATE_ROOT, readLedger(args.ledger), db)); } catch (e) { return fail(e); } },
    "/api/events": events,
    "/api/host-health": () => json(process.platform === "darwin" ? readHost() : null),
    "/api/decisions": () => { try { return json([...pendingDecisions(readAuthored(), readDispatched(), readDecisions()), ...taskDecisions()]); } catch (e) { return fail(e); } },
    "/api/decide": answer,
    "/api/sources": () => json(sourceRules()),
    "/api/tasks": () => { try { const t = readTasks(); return json({ tasks: t, pending: pendingTasks(t) }); } catch (e) { return fail(e); } },
    "/api/tasks/decide": answerTask,
    "/api/sync": forceSync,
    "/avatar/:login": async (req) => {
      const u = new URL(await avatarUrl(decodeURIComponent(req.params.login)));
      u.searchParams.set("s", "32");
      return Response.redirect(u.toString(), 302);
    },
  },
  fetch: (req) => asset(new URL(req.url).pathname),
});
console.error(`http://${args.host}:${args.port}/`);
const priorReadiness = readWorkerReadiness(STATE_ROOT);
writeWorkerReadiness(STATE_ROOT, priorReadiness.ready ? ["preflight pending"] : priorReadiness.blockers);
// Syncs and pollers run here (app/src/scheduler.ts); launchd only keeps serve itself alive.
async function jobsLoop() {
  for (;;) {
    try {
      const started = tickJobs(STATE_ROOT, localConfig(), Date.now(), process.execPath, CODE_ROOT);
      if (started.length) console.log(JSON.stringify({ event: "JOBS_STARTED", jobs: started }));
    } catch (e) {
      console.error(`error: jobs: ${(e as Error).message}`);
    }
    await Bun.sleep(15_000);
  }
}
void loop();
void loadLoop();
void logsLoop();
void deliveryLoop();
void jobsLoop();
void queueLoop();
void ssoLoop();
void authoredLoop();
if (RESPOND) void autoDecideLoop();
