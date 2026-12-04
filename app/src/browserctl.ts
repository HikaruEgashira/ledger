// Browser proxy: drive the owner's running Firefox (WebDriver BiDi on 127.0.0.1:9222) for browser-only steps
// of a task on the ledger. Only tasks of the `browser` source, only tabs this tool opened, never credentials.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { exec } from "./lib/util.ts";
import { escapeRe, localConfig } from "./lib/org.ts";
import { decideTask, idFromUrl, readTasks, TASK_LEDGER, type Incoming, type TaskRow } from "./tasks.ts";
import { cloudflareLogin, cloudflareReason, evidenceComment, parsePlan, riskyStep, verifyPlan, type Plan, type Step } from "./browserplan.ts";

const ROOT = resolve(import.meta.dir, "../..");
export const TABS = join(ROOT, "logs", "browser-tabs.json");
const LOCK = join(ROOT, "logs", "browser.lock");
export const ENDPOINT = process.env.LEDGER_BIDI ?? "ws://127.0.0.1:9222/session";
/** The label a remote host (or anyone) puts on an issue whose remaining step needs the owner's browser session. */
export const LABEL = "factory:needs-browser";
export const DONE_LABEL = "browser:done";
/** Owners whose labeled issues are taken in: browser_owners in config/config.toml, else the configured org. */
export function owners(c = localConfig()): string[] {
  const v = Array.isArray(c.browser_owners) ? c.browser_owners.filter((x: unknown) => typeof x === "string" && x) : [];
  return v.length ? v : typeof c.org === "string" && c.org ? [c.org] : [];
}
/** Hosts a task may open. A page elsewhere (a link followed by a click) is read-only until a human looks. */
export const HOSTS = [/^github\.com$/, /^dash\.cloudflare\.com$/, /^console\.aws\.amazon\.com$/, /(^|\.)signin\.aws\.amazon\.com$/];
/** Extra domains (and their subdomains) a task may open: browser_host_domains in config/config.toml. */
export function hosts(c = localConfig()): RegExp[] {
  const extra = Array.isArray(c.browser_host_domains) ? c.browser_host_domains.filter((x: unknown) => typeof x === "string" && x) : [];
  return [...HOSTS, ...extra.map((d: string) => new RegExp(`(^|\\.)${escapeRe(d)}$`))];
}

export const allowedUrl = (u: string, allowed = hosts()): boolean => {
  try {
    const x = new URL(u);
    return x.protocol === "https:" && allowed.some((h) => h.test(x.hostname));
  } catch {
    return false;
  }
};

/** A credential step: passkey, password, one-time code, sudo. The agent never answers these; the human does. */
export function authChallenge(p: { url: string; text: string; credInput: boolean }): string | null {
  if (p.credInput) return "password field";
  const u = p.url.toLowerCase();
  if (/\/sessions\/(two-factor|sudo|verified-device)|\/sudo\b|webauthn|passkey|\/login\b|\/signin\b|\/oauth\/authorize/.test(u)) return `auth url ${new URL(p.url).pathname}`;
  const t = p.text.slice(0, 4000);
  if (/Confirm access|Use your passkey|Use passkey|Authentication code|two-factor|Verify your identity|Sign in to GitHub|Enter your password|パスキー|認証コード/i.test(t)) return "auth prompt on page";
  return null;
}

/** Collect: one search call for every open labeled issue of the owners; one task per issue. */
export function collect(run = exec, who = owners()): Incoming[] {
  return collectBodies(run, who).map((x) => x.incoming);
}
export function collectBodies(run = exec, who = owners()): { incoming: Incoming; body: string }[] {
  if (!who.length) throw new Error("browser_owners (or org) must be set in config/config.toml");
  const q = `${who.map((o) => `org:${o}`).join(" ")} is:issue is:open label:${LABEL}`;
  const r = run(["gh", "api", "-X", "GET", "search/issues", "-f", `q=${q}`, "-f", "per_page=50", "--jq", ".items"], { timeoutMs: 60_000 });
  if (r.code !== 0) throw new Error(`search failed: ${r.stderr.trim()}`);
  return (JSON.parse(r.stdout || "[]") as any[]).map((i) => ({ body: String(i.body ?? ""), incoming: {
    source: "browser",
    axis: "review" as const,
    id: "",
    url: i.html_url,
    title: String(i.title).slice(0, 200),
    counterpart: i.user?.login ?? "",
    activity: i.updated_at,
    ball: "mine" as const,
    summary: String(i.body ?? "").slice(0, 300),
  } }));
}

// --- tick: the resident server's deterministic pass (no model) ----------------------------
// Each tick takes in the labeled issues and runs their browser-steps. A run that ended on the requester (exit 1) is not
// retried until the issue body changes: its own failure comment bumps the issue's updated_at.
export const RUNS = join(ROOT, "logs", "browser-runs.json");
type Runs = Record<string, { body: string; code: number; at: string }>;
export const bodyKey = (body: string) => String(Bun.hash(body));
/** Answers that let `run` go on: identity approved, Cloudflare login done, the risky step approved. */
const GO = /^(認証した|ログインした|実行する)/;
const STOP = /^(中止|実行しない)/;
export type TickAction = { id: string; act: "run" | "relaunch-run" | "stop" | "settle" };
export function tickPlan(rows: TaskRow[], open: { id: string; body: string }[], runs: Runs): TickAction[] {
  const live = new Map(open.map((o) => [o.id, o.body]));
  const out: TickAction[] = [];
  for (const r of rows) {
    if (r.source !== "browser" || r.ball === "done") continue;
    const body = live.get(r.id);
    // The label is gone (browser:done by hand, closed, or taken back): nothing is left for the browser.
    if (body === undefined) {
      if (r.ball === "mine") out.push({ id: r.id, act: "settle" });
      continue;
    }
    if (r.ball === "human" && r.answer) {
      if (STOP.test(r.answer.choice)) out.push({ id: r.id, act: "stop" });
      else if (GO.test(r.answer.choice)) out.push({ id: r.id, act: r.answer.choice.startsWith("ログインした") ? "relaunch-run" : "run" });
      continue;
    }
    if (r.ball !== "mine") continue;
    const last = runs[r.id];
    if (last && last.code === 1 && last.body === bodyKey(body)) continue;
    out.push({ id: r.id, act: "run" });
  }
  return out;
}
async function tick(): Promise<number> {
  const found = collectBodies();
  const now = new Date().toISOString();
  const open = found.map((f) => ({ id: idFromUrl(f.incoming.url) ?? "", body: f.body }));
  const runs: Runs = existsSync(RUNS) ? JSON.parse(readFileSync(RUNS, "utf8")) : {};
  // A failed run's own comment is new activity; taking it in would put the ball back on me with nothing to do.
  const fresh = found.filter((f, i) => !(runs[open[i]!.id]?.code === 1 && runs[open[i]!.id]!.body === bodyKey(f.body)));
  if (fresh.length) {
    const up = exec(["bun", TASKS_CLI, "upsert"], { input: fresh.map((f) => JSON.stringify(f.incoming)).join("\n") + "\n", timeoutMs: 60_000 });
    if (up.code !== 0) throw new Error(`upsert failed: ${up.stderr.trim()}`);
  }
  const rows = readTasks();
  for (const a of tickPlan(rows, open, runs)) {
    const row = rows.find((r) => r.id === a.id)!;
    if (a.act === "settle") {
      tasksCli(["record", a.id, "--ball", "done", "--note", `${LABEL} が外れた`]);
    } else if (a.act === "stop") {
      const { repo, number } = issueOf(a.id);
      gh(["issue", "comment", number, "-R", repo, "--body", `利用者が「${row.answer!.choice}」と答えたため、ledger はこの代理操作を止めた。`]);
      tasksCli(["record", a.id, "--ball", "theirs", "--follow-up", followUp(), "--note", `利用者の答え: ${row.answer!.choice}`]);
    } else {
      if (a.act === "relaunch-run") await relaunch("bidi"), await Bun.sleep(5000);
      if (row.ball === "human") tasksCli(["record", a.id, "--ball", "mine", "--note", `利用者の答え「${row.answer!.choice}」で再開`]);
      let code: number;
      try {
        // The row as answered: runPlan reads the answer to know which risky step the owner approved.
        code = await runPlan(a.id, row);
      } catch (e) {
        console.error(`run ${a.id}: ${(e as Error).message}`);
        code = 2;
      }
      runs[a.id] = { body: bodyKey(open.find((o) => o.id === a.id)!.body), code, at: now };
      mkdirSync(dirname(RUNS), { recursive: true });
      writeFileSync(RUNS, JSON.stringify(runs, null, 2));
    }
    console.log(JSON.stringify({ tick: a.act, id: a.id }));
  }
  return 0;
}

// --- GitHub Mobile -----------------------------------------------------------------
// GitHub's identity checks (sudo "Confirm access", login two-factor) offer GitHub Mobile next to passkey, password and
// codes. Choosing GitHub Mobile is the one control the agent presses: it types nothing, and the human approves on the phone.
export const MOBILE_LABEL = "Use GitHub Mobile";
export type Control = { text: string; href?: string; action?: string };
/** The GitHub Mobile option among the visible controls; never a passkey, password, authenticator or SMS control. */
export function pickMobile(controls: Control[]): number {
  return controls.findIndex((c) => {
    const t = c.text.replace(/\s+/g, " ").trim();
    const sig = `${t} ${c.href ?? ""} ${c.action ?? ""}`;
    if (/passkey|webauthn|password|authenticator|totp|sms|security key|recovery/i.test(sig)) return false;
    return t === MOBILE_LABEL || /\/sessions\/two-factor\/mobile\b/.test(c.href ?? "") || /#(showGitHubMobile|githubMobileRetry)\b/.test(c.action ?? "");
  });
}
/** The number GitHub shows to tap in GitHub Mobile: a standalone 2-3 digit line of the visible page. */
export function mobileCode(text: string): string | null {
  const m = text.split("\n").map((l) => l.trim()).find((l) => /^\d{2,3}$/.test(l));
  return m ?? null;
}
export const mobileReason = (code: string | null, url: string) =>
  `GitHub Mobile で承認してください${code ? `（番号 ${code}）` : ""} (${url})`;
/** GitHub gave up on the request (the number is void): stop waiting, the human's turn goes back to the browser. */
export const mobileExpired = (text: string) => /Verification request timed out|could not verify your identity/i.test(text);
/** What the agent answers itself once GitHub Mobile approval is seen; the human only approves on the phone. */
export const APPROVED = "認証した";
/** While waiting, the human's turn carries the number and no options: there is nothing to press on the ledger. */
export const mobileDispatchArgs = (id: string, code: string | null, url: string) => [
  "dispatch", id, "--reason", mobileReason(code, url),
  "--no-recommend", "人は GitHub Mobile で承認するだけ。承認は agent が画面の遷移で検出し、自分で「認証した」と閉じる",
];
/** Approval seen: the agent closes the human's turn with 認証した (by auto) and takes the ball back. */
export function closeHumanTurn(id: string, path = TASK_LEDGER, run = exec) {
  decideTask(path, id, APPROVED, true, "auto");
  const r = run(["bun", join(ROOT, "app", "src", "tasks.ts"), "--ledger", path, "record", id, "--ball", "mine", "--note", "GitHub Mobile で承認された (agent が検出)"], { timeoutMs: 60_000 });
  if (r.code !== 0) throw new Error(`record failed: ${r.stderr.trim()}`);
  if (run === exec) notifyNow(id);
}
type Seen = { url: string; challenge: string | null; text: string };
/**
 * Wait for the approval: the page leaves the identity check. Each poll is its own short BiDi session (the endpoint
 * allows one session and other workers share it). A new number is announced again. Timeout leaves the human's turn.
 */
export async function awaitApproval(o: {
  poll: () => Promise<Seen>;
  notify: (code: string | null, url: string) => void;
  resume: () => void;
  /** GitHub voids a request after about a minute: press GitHub Mobile's Retry and return the new screen. */
  retry?: () => Promise<Seen | null>;
  first: Seen;
  timeoutMs: number;
  everyMs?: number;
  sleep?: (ms: number) => Promise<unknown>;
  now?: () => number;
}): Promise<{ approved: boolean; expired?: boolean; last: Seen }> {
  const now = o.now ?? Date.now, sleep = o.sleep ?? Bun.sleep, every = o.everyMs ?? 4000;
  let code = mobileCode(o.first.text);
  o.notify(code, o.first.url);
  const end = now() + o.timeoutMs;
  let last = o.first;
  while (now() < end) {
    await sleep(every);
    last = await o.poll();
    if (!last.challenge) {
      o.resume();
      return { approved: true, last };
    }
    if (mobileExpired(last.text)) {
      const again = o.retry ? await o.retry() : null;
      if (!again) return { approved: false, expired: true, last };
      last = again;
      if (!last.challenge) {
        o.resume();
        return { approved: true, last };
      }
    }
    const c = mobileCode(last.text);
    if (c && c !== code) o.notify((code = c), last.url);
  }
  return { approved: false, last };
}

// --- tab ownership ----------------------------------------------------------------
// Firefox gives each BiDi session fresh browsing context ids, so a tab is known by a marker in window.name
// (kept across same-tab navigations) and, when a cross-site navigation cleared it, by the last URL this tool saw there.
type Tabs = Record<string, { url: string }>; // task id -> the tab this tool opened
export const readTabs = (path = TABS): Tabs => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {});
export const writeTabs = (t: Tabs, path = TABS) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(t, null, 2) + "\n");
};

/** Only a live task of the browser source may drive the browser. */
export function assertTask(id: string, rows: TaskRow[] = readTasks(TASK_LEDGER)): TaskRow {
  const r = rows.find((x) => x.id === id);
  if (!r) throw new Error(`not on the ledger: ${id}`);
  if (r.source !== "browser") throw new Error(`not a browser task: ${id}`);
  if (r.ball === "done") throw new Error(`task is done: ${id}`);
  return r;
}

// --- BiDi session -----------------------------------------------------------------
/** The endpoint allows one session: serialize ledger callers, retry while another holder finishes. */
async function withBrowser<T>(fn: (b: any) => Promise<T>): Promise<T> {
  mkdirSync(dirname(LOCK), { recursive: true });
  for (let i = 0; ; i++) {
    try {
      mkdirSync(LOCK);
      break;
    } catch {
      // A holder that died leaves the lock; it is stale after 10 minutes.
      try {
        if (Date.now() - Bun.file(LOCK).lastModified > 600_000) rmSync(LOCK, { recursive: true, force: true });
      } catch {}
      if (i > 200) throw new Error("browser lock busy");
      await Bun.sleep(1500);
    }
  }
  const { default: puppeteer } = await import("puppeteer-core");
  let b: any;
  onSignal(async () => {
    await b?.disconnect().catch(() => {});
    rmSync(LOCK, { recursive: true, force: true });
  });
  try {
    for (let i = 0; ; i++) {
      try {
        b = await puppeteer.connect({ protocol: "webDriverBiDi", browserWSEndpoint: ENDPOINT });
        break;
      } catch (e: any) {
        if (i >= 40 || !/Maximum number of active sessions|ECONNREFUSED/.test(String(e?.message))) throw e;
        await Bun.sleep(3000);
      }
    }
    return await fn(b);
  } finally {
    // Always end the session: a dropped session blocks the endpoint until Firefox restarts.
    await b?.disconnect().catch(() => {});
    rmSync(LOCK, { recursive: true, force: true });
    onSignal(null);
  }
}

// A killed process (SIGTERM from launchd, SIGINT, pkill) must still end the BiDi session, or Firefox refuses every
// later session until it restarts.
let cleanup: (() => Promise<void>) | null = null;
let trapped = false;
function onSignal(fn: (() => Promise<void>) | null) {
  cleanup = fn;
  if (trapped || !fn) return;
  trapped = true;
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const)
    process.on(sig, () => {
      const c = cleanup;
      cleanup = null;
      (c ? c() : Promise.resolve()).finally(() => process.exit(128 + (sig === "SIGINT" ? 2 : sig === "SIGHUP" ? 1 : 15)));
    });
}

export const marker = (id: string) => `ledger-browser:${id}`;
const nameOf = (p: any): Promise<string> => p.evaluate(() => window.name).catch(() => "");
async function ownPage(b: any, id: string): Promise<any> {
  const known = readTabs()[id];
  if (!known) throw new Error(`no tab opened for ${id}; run open first`);
  const pages: any[] = await b.pages();
  for (const p of pages) if ((await nameOf(p)) === marker(id)) return p;
  // Only an unmarked tab showing exactly our last URL; a tab carrying anyone else's marker is never taken.
  for (const p of pages) if (p.url() === known.url && !(await nameOf(p))) return p;
  throw new Error(`the tab for ${id} is gone; run open again`);
}
async function remember(p: any, id: string) {
  await p.evaluate((n: string) => { window.name = n; }, marker(id)).catch(() => {});
  const t = readTabs();
  t[id] = { url: p.url() };
  writeTabs(t);
}
async function state(p: any) {
  const url: string = p.url();
  const { text, credInput } = await p.evaluate(() => ({
    text: document.body?.innerText ?? "",
    credInput: [...document.querySelectorAll('input[type^="pass"],input[autocomplete="one-time-code"]')].some((e: any) => e.offsetParent !== null),
  }));
  return { url, text, credInput, challenge: authChallenge({ url, text, credInput }) };
}
const settle = (p: any) => p.waitForNetworkIdle({ idleTime: 800, timeout: 15_000 }).catch(() => {});

/** Exit 3 = a credential step: the tab is in front and the human's turn. */
const HUMAN = 3;
let lastSeen: { url: string; text: string; challenge: string | null } = { url: "", text: "", challenge: null };
function report(s: { url: string; text: string; challenge: string | null }, max = 3000) {
  lastSeen = { url: s.url, text: s.text, challenge: s.challenge };
  console.log(JSON.stringify({ url: s.url, challenge: s.challenge, text: s.text.slice(0, max) }));
  return s.challenge ? HUMAN : 0;
}

export async function main(argv: string[]): Promise<number> {
  const [cmd, id, ...rest] = argv;
  if (cmd === "collect") {
    for (const i of collect()) console.log(JSON.stringify(i));
    return 0;
  }
  if (cmd === "tick") return tick();
  if (cmd === "run" && id) {
    return runPlan(id, assertTask(id));
  }
  if (cmd === "relaunch" && (id === "normal" || id === "bidi")) return relaunch(id);
  if (cmd === "mobile" && id) {
    assertTask(id);
    return mobile(id, Number(rest[0] ?? 600));
  }
  const ops = ["open", "goto", "read", "click", "fill", "shot", "handoff", "close"];
  if (!cmd || !ops.includes(cmd) || !id) {
    console.error("usage: browserctl.ts collect | tick | {open|goto} ID URL | read ID | click ID TEXT | fill ID SELECTOR VALUE | shot ID PATH | handoff ID | mobile ID [TIMEOUT_SEC] | close ID | run ID | relaunch normal|bidi");
    return 2;
  }
  assertTask(id);
  return withBrowser(async (b) => {
    if (cmd === "open" || cmd === "goto") {
      const url = rest[0] ?? "";
      if (!allowedUrl(url)) throw new Error(`host not allowed: ${url}`);
      let p: any;
      if (cmd === "open") {
        p = await b.newPage();
      } else p = await ownPage(b, id);
      await p.goto(url, { waitUntil: "load", timeout: 60_000 });
      await settle(p);
      await remember(p, id);
      return report(await state(p));
    }
    const p = await ownPage(b, id);
    if (cmd === "read") return report(await state(p), 8000);
    if (cmd === "handoff") {
      await p.bringToFront();
      const s = await state(p);
      console.log(JSON.stringify({ url: s.url, challenge: s.challenge, front: true }));
      return 0;
    }
    if (cmd === "close") {
      await p.close();
      const t = readTabs();
      delete t[id];
      writeTabs(t);
      return 0;
    }
    if (cmd === "shot") {
      await p.screenshot({ path: rest[0], fullPage: false });
      console.log(rest[0]);
      return 0;
    }
    const before = await state(p);
    if (before.challenge) return report(before);
    if (!allowedUrl(before.url)) throw new Error(`refusing to act off the allowed hosts: ${before.url}`);
    if (cmd === "click") {
      const want = rest.join(" ").trim();
      const hit = await p.evaluate((w: string) => {
        const els = [...document.querySelectorAll('button, a, input[type=submit], input[type=button], [role=button], [role=menuitem], label, summary')] as any[];
        const el = els.find((e) => (e.innerText || e.value || e.getAttribute("aria-label") || "").trim() === w && e.offsetParent !== null);
        if (!el) return false;
        el.scrollIntoView({ block: "center" });
        el.click();
        return true;
      }, want);
      if (!hit) throw new Error(`no visible control named: ${want}`);
    } else {
      const [sel, ...v] = rest;
      const el = await p.$(sel);
      if (!el) throw new Error(`no element: ${sel}`);
      const kind = await el.evaluate((e: any) => `${e.type ?? ""} ${e.autocomplete ?? ""}`);
      if (/password|one-time-code/.test(kind)) return report({ ...before, challenge: "credential field" });
      await el.evaluate((e: any) => { e.value = ""; });
      await el.type(v.join(" "));
    }
    await settle(p);
    await remember(p, id);
    return report(await state(p));
  });
}

const TASKS_CLI = join(ROOT, "app", "src", "tasks.ts");
/** `record --ball theirs` requires a follow-up time: look again after two days. */
const followUp = () => new Date(Date.now() + 2 * 86_400_000).toISOString();
function tasksCli(args: string[], run = exec) {
  const r = run(["bun", TASKS_CLI, ...args], { timeoutMs: 60_000 });
  if (r.code !== 0) throw new Error(`tasks.ts ${args[0]} failed: ${r.stderr.trim()}`);
  if (args[0] === "dispatch") notifyNow(args[1]!);
}
/** The human's turn reaches GitHub at once (a GitHub Mobile number lasts about a minute); runs beside the polling. */
function notifyNow(id: string) {
  if (process.env.LEDGER_NO_NOTIFY) return;
  Bun.spawn(["bun", join(ROOT, "app", "src", "decide-gh.ts"), "sync", id], { stdio: ["ignore", "inherit", "inherit"] });
}

/** Press the GitHub Mobile control chosen by pickMobile (the one tested rule); false when the page has none. */
async function chooseMobile(p: any): Promise<boolean> {
  const controls: Control[] = await p.evaluate(() =>
    ([...document.querySelectorAll("button, a")] as any[]).filter((e) => e.offsetParent !== null).map((e) => ({ text: e.innerText ?? "", href: e.getAttribute("href") ?? "", action: e.getAttribute("data-action") ?? "" })),
  );
  const i = pickMobile(controls);
  if (i < 0) return false;
  await p.evaluate((i: number) => (([...document.querySelectorAll("button, a")] as any[]).filter((e) => e.offsetParent !== null)[i] as any).click(), i);
  return true;
}

/**
 * Exit 0 = approved in GitHub Mobile, the page moved on and the task is mine again.
 * Exit 3 = no GitHub Mobile option, or not approved in time: the tab is in front and the human's turn stays.
 */
async function mobile(id: string, timeoutSec: number): Promise<number> {
  const first = await withBrowser(async (b) => {
    const p = await ownPage(b, id);
    const s = await state(p);
    if (!s.challenge) return { ...s, chose: "none-needed" as const };
    if (new URL(s.url).hostname !== "github.com") return { ...s, chose: "not-github" as const };
    const already = /\/sessions\/two-factor\/mobile\b/.test(s.url) || mobileCode(s.text) !== null;
    if (!already) {
      if (!(await chooseMobile(p))) {
        await p.bringToFront();
        return { ...s, chose: "no-mobile" as const };
      }
      await settle(p);
      // The number is drawn after the push is sent.
      for (let k = 0; k < 10 && !mobileCode((await state(p)).text); k++) await Bun.sleep(1000);
    }
    await p.bringToFront();
    return { ...(await state(p)), chose: "mobile" as const };
  });
  if (first.chose === "none-needed") return report(first);
  if (first.chose !== "mobile") {
    console.log(JSON.stringify({ url: first.url, challenge: first.challenge, mobile: false, reason: first.chose }));
    return HUMAN;
  }
  const r = await awaitApproval({
    first,
    timeoutMs: timeoutSec * 1000,
    poll: () => withBrowser(async (b) => state(await ownPage(b, id))),
    retry: () =>
      withBrowser(async (b) => {
        const p = await ownPage(b, id);
        if (!(await chooseMobile(p))) return null;
        await settle(p);
        for (let k = 0; k < 10 && !mobileCode((await state(p)).text); k++) await Bun.sleep(1000);
        return state(p);
      }),
    notify: (code, url) => {
      tasksCli(mobileDispatchArgs(id, code, url));
      console.error(JSON.stringify({ mobile: true, code, url }));
    },
    resume: () => closeHumanTurn(id),
  });
  if (r.approved) {
    await withBrowser(async (b) => remember(await ownPage(b, id), id));
    return report(r.last);
  }
  // The number on the ledger is void now: the question goes back to the browser check.
  await withBrowser(async (b) => (await ownPage(b, id)).bringToFront());
  tasksCli(["dispatch", id, "--reason", `GitHub Mobile の承認が${r.expired ? "期限切れになった" : "期限内に無かった"}。Firefox で本人確認を通して (${r.last.url})`, "--option", `${APPROVED}（推奨）`, "--option", "中止"]);
  console.log(JSON.stringify({ url: r.last.url, challenge: r.last.challenge, mobile: true, approved: false, expired: !!r.expired }));
  return HUMAN;
}

// --- run: execute the structured hand-off --------------------------------------------
const issueOf = (id: string) => {
  const m = /^browser:([^/]+\/[^#]+)#(\d+)$/.exec(id);
  if (!m) throw new Error(`not an issue task: ${id}`);
  return { repo: m[1]!, number: m[2]! };
};
function gh(args: string[], run = exec) {
  const r = run(["gh", ...args], { timeoutMs: 60_000 });
  if (r.code !== 0) throw new Error(`gh ${args.slice(0, 2).join(" ")} failed: ${r.stderr.trim()}`);
  return r.stdout;
}
const stepArgs = (s: Step): string[] =>
  s.op === "read" ? ["read"] : s.op === "goto" ? ["goto", s.url] : s.op === "click" ? ["click", s.text] : s.op === "fill" ? ["fill", s.selector, s.value] : ["read"];

/**
 * Exit 0 = every step ran, the end state verified, evidence commented, label swapped to browser:done.
 * Exit 3 = the human's turn is on the ledger (identity check, Cloudflare login, risky step); run again after it.
 * Exit 1 = the plan is missing parts or the verification failed: commented on the issue, ball back to the requester.
 */
async function runPlan(id: string, row: TaskRow): Promise<number> {
  const { repo, number } = issueOf(id);
  const body = JSON.parse(gh(["api", `repos/${repo}/issues/${number}`])).body ?? "";
  const { plan, missing } = parsePlan(body);
  if (!plan) {
    gh(["issue", "comment", number, "-R", repo, "--body", `ledger はこの手順を実行できない。本文に次が足りない:\n${missing.map((m) => `- ${m}`).join("\n")}\n\n形式: HikaruEgashira/ledger docs/browser-proxy.md`]);
    tasksCli(["record", id, "--ball", "theirs", "--follow-up", followUp(), "--note", `browser-steps が不足: ${missing.join("; ")}`]);
    return 1;
  }
  const t0 = Date.now();
  let human = 0;
  const step = async (args: string[]): Promise<number> => {
    let c = await main([args[0]!, id, ...args.slice(1)]);
    if (c !== HUMAN) return c;
    if (cloudflareLogin(lastSeen.url)) {
      const h = Date.now();
      await relaunch("normal");
      human += Date.now() - h;
      tasksCli(["dispatch", id, "--reason", cloudflareReason(lastSeen.url), "--option", "ログインした（推奨）", "--option", "中止"]);
      return HUMAN;
    }
    const h = Date.now();
    c = await main(["mobile", id]);
    human += Date.now() - h;
    if (c !== 0) return HUMAN;
    return main(["read", id]);
  };
  const open = readTabs()[id] ? ["goto", plan.start] : ["open", plan.start];
  let c = await step(open);
  if (c) return c;
  for (const s of plan.steps) {
    // The owner's 「実行する」 on the ledger approves exactly the step that question named.
    const said = row.answer?.choice.startsWith("実行する") && row.question?.includes(`「${(s as any).text}」`);
    if (riskyStep(s, plan.approved) && !said) {
      tasksCli(["dispatch", id, "--reason", `不可逆・費用の発生する操作「${(s as any).text}」を実行してよいか (${repo}#${number})`, "--option", "実行しない（推奨）", "--option", "実行する"]);
      return HUMAN;
    }
    if (s.op === "expect") {
      if (!lastSeen.text.includes(s.text)) {
        c = await step(["read"]);
        if (c) return c;
      }
      if (!lastSeen.text.includes(s.text)) return fail(`画面に「${s.text}」が無い (${lastSeen.url})`);
      continue;
    }
    c = await step(stepArgs(s));
    if (c) return c;
  }
  // The form state survives a reload in Firefox: verify by the API, never by reloading the page.
  const verify = plan.verify ? verifyPlan(plan.verify) : undefined;
  const pageExcerpt = lastSeen.text;
  await main(["shot", id, join(ROOT, "logs", "browser", `${id.replace(/[^\w.-]+/g, "_")}.png`)]).catch(() => 0);
  const comment = evidenceComment({ plan, finalUrl: lastSeen.url, pageExcerpt, verify, humanSec: Math.round(human / 1000), totalSec: Math.round((Date.now() - t0) / 1000) });
  if (verify && !verify.ok) return fail(`API の確認が通らない\n\n${comment}`);
  gh(["issue", "comment", number, "-R", repo, "--body", comment]);
  gh(["issue", "edit", number, "-R", repo, "--remove-label", LABEL, "--add-label", DONE_LABEL]);
  await main(["close", id]).catch(() => 0);
  tasksCli(["record", id, "--ball", "done", "--note", `browser:done (${Math.round((Date.now() - t0) / 1000)}s, human ${Math.round(human / 1000)}s)`]);
  console.log(JSON.stringify({ done: true, url: lastSeen.url, verified: verify?.ok ?? null }));
  return 0;

  function fail(why: string) {
    gh(["issue", "comment", number, "-R", repo, "--body", `ledger の代理操作が完了しなかった: ${why}`]);
    tasksCli(["record", id, "--ball", "theirs", "--follow-up", followUp(), "--note", why.split("\n")[0]!]);
    return 1;
  }
}

/** Switch Firefox between a normal launch (Cloudflare login works) and BiDi (ledger drives it). Tabs come back with "restore previous session". */
async function relaunch(mode: "normal" | "bidi"): Promise<number> {
  exec(["osascript", "-e", 'tell application "Firefox" to quit'], { timeoutMs: 30_000 });
  for (let i = 0; i < 30 && exec(["pgrep", "-x", "firefox"]).code === 0; i++) await Bun.sleep(1000);
  const args = mode === "bidi" ? ["--args", "--remote-debugging-port", "9222", "--remote-allow-hosts", "localhost"] : [];
  const r = exec(["open", "-a", "Firefox", ...args], { timeoutMs: 30_000 });
  console.log(JSON.stringify({ relaunched: mode, code: r.code }));
  return r.code;
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (c) => process.exit(c),
    (e) => {
      console.error(String(e?.message ?? e));
      process.exit(1);
    },
  );
}
