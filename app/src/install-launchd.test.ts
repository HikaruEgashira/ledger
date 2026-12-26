// scripts/install-launchd.sh with launchctl, plutil and sudo replaced: no root and no macOS here.
import { afterAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { runningWorkers } from "./lib/store-copy.ts";
import * as store from "./lib/store.ts";

const REPO = resolve(import.meta.dir, "../..");
// Each test runs the installer several times, past the default 5 s on a busy host.
setDefaultTimeout(30_000);
const temp: string[] = [];
afterAll(() => temp.forEach((d) => rmSync(d, { recursive: true, force: true })));

let base: string, code: string, home: string, bin: string, root: string, calls: string, plist: string, state: string;
const script = (name: string, body: string) => writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "install-launchd-")));
  temp.push(base);
  [code, home, bin, root, calls] = ["checkout", "home", "bin", "opt/ledger", "calls"].map((p) => join(base, p)) as [string, string, string, string, string];
  plist = join(home, "Library/LaunchAgents/com.test.reviewctl-serve.plist");
  state = join(home, ".local/state/ledger/data");
  for (const d of [code, home, bin, dirname(root), join(base, "loaded")]) mkdirSync(d);
  for (const p of ["app/src", "app/webui", "app/package.json", "app/bun.lock", "app/bunfig.toml", "packages/core/src", "packages/core/package.json", "packages/core/dashboard.js", "skills", "scripts", "launchd", "AGENTS.md"])
    cpSync(join(REPO, p), join(code, p), { recursive: true });
  // The way bun installs a file: dependency: real directories, absolute links to the files in the checkout.
  const dep = join(code, "app/node_modules/@hikae/ledger-core");
  mkdirSync(join(dep, "src"), { recursive: true });
  for (const f of ["package.json", "dashboard.js", ...readdirSync(join(code, "packages/core/src")).map((n) => `src/${n}`)]) symlinkSync(join(code, "packages/core", f), join(dep, f));
  mkdirSync(join(code, "app/dist"));
  writeFileSync(join(code, "app/dist/index.html"), "built");
  mkdirSync(join(base, "private-extensions"));
  writeFileSync(join(base, "private-extensions/note.md"), "ext", { mode: 0o666 });
  symlinkSync(join(base, "private-extensions"), join(code, "extensions"));
  mkdirSync(join(code, "config"));
  const off = ["request-sync", "direct-sync", "mention-sync", "task-sync", "issue-sync", "team-poller", "decide-gh", "code-sync", "tiers"].map((j) => `review-${j}`);
  writeFileSync(join(code, "config/config.toml"), `org = "example-org"\nlaunchd_label_prefix = "com.test"\nghtkn_read_app = "example-org/read"\ndisabled_jobs = ${JSON.stringify(off)}\n`);
  chmodSync(join(code, "config/config.toml"), 0o664);

  writeFileSync(calls, "");
  // install and build are recorded; everything else runs on the real bun.
  script("bun", `case "$1 $2" in "install "*|"run build") echo "bun $*" >> '${calls}'; [ -z "$FAIL_BUILD" ]; exit;; esac
case "$2" in *realpathSync*) [ -z "$FAKE_BUN_REAL" ] || { echo "$FAKE_BUN_REAL"; exit; };; esac
exec '${process.execPath}' "$@"`);
  for (const n of ["claude", "gh", "plutil"]) script(n, "exit 0");
  // As root it would chown; here files stay ours, so uid 0 in a find stands for us. Ancestors of the copy answer from UNSAFE_PARENT.
  script("sudo", `echo "sudo $*" >> '${calls}'
case "$1" in
  chown) exit 0;;
  find) shift
    if [ "$2" = -prune ]; then [ "$1" != "$UNSAFE_PARENT" ] || echo "$1"; exit 0; fi
    p=$1; shift; exec find "$p" \\( ! -user "$(id -u)" -o -perm -020 -o -perm -002 -o -type l \\) -print;;
  mv) if [ -n "$FAIL_SWAP" ] && [ "$2" = '${root}.staging' ]; then exit 1; fi;;
esac
exec "$@"`);
  script("launchctl", `echo "launchctl $*" >> '${calls}'
case "$1" in
  print) [ -e '${base}/loaded/'"\${2##*/}" ];;
  bootout) rm '${base}/loaded/'"\${2##*/}" 2>/dev/null;;
  bootstrap) if [ -n "$FAIL_BOOTSTRAP" ] && grep -q '${root}/app' "$3"; then exit 5; fi
    n=\${3##*/}; : > '${base}/loaded/'"\${n%.plist}";;
esac`);
});

function install(env: Record<string, string> = {}) {
  const r = Bun.spawnSync(["/bin/sh", join(code, "scripts/install-launchd.sh")], {
    cwd: base, env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, TMPDIR: base, LEDGER_INSTALL_DIR: root, ...env }, stdout: "pipe", stderr: "pipe",
  });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}
const ok = (env?: Record<string, string>) => { const r = install(env); expect(r).toMatchObject({ code: 0 }); return r; };
const canRunPs = () => { try { return Bun.spawnSync(["ps", "-p", String(process.pid)]).success; } catch { return false; } };
const log = () => readFileSync(calls, "utf8").trim().split("\n");
const loaded = () => readdirSync(join(base, "loaded"));
const tree = (d: string) => [d, ...(readdirSync(d, { recursive: true }) as string[]).map((f) => join(d, f))];
const strings = (xml: string, key: string) => {
  const body = new RegExp(`<key>${key}</key>\\s*(<array>[\\s\\S]*?</array>|<string>[^<]*</string>)`).exec(xml)![1]!;
  return [...body.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1]!);
};
/** The plist an installer before this one wrote: it runs in the checkout and keeps the store there. */
function oldAgent(): string {
  const xml = `<plist><dict><key>ProgramArguments</key><array><string>bun</string><string>run</string><string>start</string></array>
<key>StandardErrorPath</key>
<string>${code}/logs/reviewctl-serve.error.log</string>
<key>StandardOutPath</key>
<string>${code}/logs/reviewctl-serve.log</string>
<key>WorkingDirectory</key><string>${code}/app</string></dict></plist>\n`;
  mkdirSync(dirname(plist), { recursive: true });
  writeFileSync(plist, xml);
  writeFileSync(join(base, "loaded/com.test.reviewctl-serve"), "");
  return xml;
}
// A separate process, so that no connection stays open in this one.
const bunRun = (js: string) => {
  const r = Bun.spawnSync([process.execPath, "-e", `import * as store from ${JSON.stringify(join(REPO, "app/src/lib/store.ts"))}; ${js}`], { env: { PATH: process.env.PATH }, stdout: "pipe", stderr: "pipe" });
  expect(r.stderr.toString()).toBe("");
  return r.stdout.toString().trim();
};
const seed = (dir: string, text: string) => bunRun(`store.append(${JSON.stringify(join(dir, "probe"))}, { event: ${JSON.stringify(text)} })`);
const events = (dir: string) => bunRun(`console.log(store.rows(${JSON.stringify(join(dir, "probe"))}).map((r) => r.event).join())`);

test("the plist starts the copy and names neither the checkout nor a bun the user can replace", () => {
  // The bun running the tests may itself be out of the user's reach (nix), so name one that is not.
  const mine = join(bin, "real-bun");
  script("real-bun", "exit 0");
  ok({ FAKE_BUN_REAL: mine });
  const xml = readFileSync(plist, "utf8");
  expect(strings(xml, "ProgramArguments")).toEqual([join(root, "bin/bun"), "--no-install", "src/server.ts", "--port", "8765", "--interval", "60"]);
  expect(strings(xml, "WorkingDirectory")).toEqual([join(root, "app")]);
  expect(strings(xml, "LEDGER_STATE_DIR")).toEqual([state]);
  expect(strings(xml, "StandardOutPath")).toEqual([join(state, "logs/reviewctl-serve.log")]);
  expect(strings(xml, "StandardErrorPath")).toEqual([join(state, "logs/reviewctl-serve.error.log")]);
  expect(xml).not.toContain(code);
  expect(xml).not.toMatch(/@[A-Z_]+@/);
  expect(existsSync(join(state, "logs"))).toBe(true);
  expect(loaded()).toEqual(["com.test.reviewctl-serve"]);
  expect(log().filter((l) => l.startsWith("bun "))).toEqual(["bun install --frozen-lockfile", "bun run build"]);
});

test("a bun the user cannot write is run where it is", () => {
  const real = realpathSync("/bin/sh");
  ok({ FAKE_BUN_REAL: real });
  expect(strings(readFileSync(plist, "utf8"), "ProgramArguments")[0]).toBe(real);
  expect(existsSync(join(root, "bin"))).toBe(false);
});

test("the copy is made root's, writable by nobody else, before it is put in place", () => {
  ok();
  const l = log(), at = (s: string) => l.indexOf(s);
  const swap = at(`sudo mv ${root}.staging ${root}`);
  expect(at(`sudo chown -R 0:0 ${root}.staging`)).toBeGreaterThan(l.findLastIndex((s) => s.startsWith("sudo cp ")));
  expect(at(`sudo chmod -R u=rwX,go=rX ${root}.staging`)).toBeGreaterThan(at(`sudo chown -R 0:0 ${root}.staging`));
  expect(swap).toBeGreaterThan(at(`sudo chmod -R u=rwX,go=rX ${root}.staging`));
  expect(l.slice(swap + 1).filter((s) => s.startsWith("sudo cp"))).toEqual([]);
  // Sources were 0664 and 0666.
  expect(tree(root).filter((f) => (statSync(f).mode & 0o022) !== 0)).toEqual([]);
  expect(statSync(root).mode & 0o777).toBe(0o755);
  // Every parent directory was checked too.
  for (let p = dirname(root); ; p = dirname(p)) {
    expect(l.some((s) => s.startsWith(`sudo find ${p} -prune `))).toBe(true);
    if (p === "/") break;
  }
});

test("the copy has no symlink and holds what serve reads", () => {
  ok();
  expect(tree(root).filter((f) => lstatSync(f).isSymbolicLink())).toEqual([]);
  for (const f of ["app/node_modules/@hikae/ledger-core/src/index.ts", "packages/core/package.json", "scripts/rfq.sh", "skills/doctor/SKILL.md", "extensions/note.md", "config/config.toml", "app/dist/index.html"])
    expect(existsSync(join(root, f))).toBe(true);
  expect(existsSync(join(root, ".git"))).toBe(false);
});

test("a parent directory others can write is refused before anything is built or copied", () => {
  const r = install({ UNSAFE_PARENT: dirname(root) });
  expect(r.code).toBe(1);
  expect(r.err).toContain("must be owned by root");
  expect(existsSync(root)).toBe(false);
  expect(log().filter((l) => !l.startsWith("sudo find"))).toEqual([]);
});

test("an existing directory that is not an installed ledger is left alone", () => {
  mkdirSync(root);
  writeFileSync(join(root, "mine"), "");
  expect(install().err).toContain("is not an installed ledger");
  expect(readdirSync(root)).toEqual(["mine"]);
});

test("the first install copies the checkout's store and artifacts, and keeps the originals", () => {
  oldAgent();
  seed(code, "kept");
  mkdirSync(join(code, "review-artifacts/records"), { recursive: true });
  writeFileSync(join(code, "review-artifacts/records/a.json"), "{}");
  ok();
  expect(events(state)).toBe("kept");
  expect(events(code)).toBe("kept");
  for (const d of [state, code]) expect(readFileSync(join(d, "review-artifacts/records/a.json"), "utf8")).toBe("{}");
  // serve was stopped before the copy, and started after it.
  const l = log();
  expect(l.findIndex((s) => s.startsWith("launchctl bootout") && s.endsWith("reviewctl-serve"))).toBeLessThan(l.findIndex((s) => s.startsWith("launchctl bootstrap")));

  // A rerun takes the new code and leaves the live store alone.
  seed(state, "later");
  writeFileSync(join(code, "app/dist/index.html"), "rebuilt");
  ok();
  expect(readFileSync(join(root, "app/dist/index.html"), "utf8")).toBe("rebuilt");
  expect(readFileSync(`${root}.previous/app/dist/index.html`, "utf8")).toBe("built");
  expect(events(state)).toBe("kept,later");
  expect(events(code)).toBe("kept");
});

test("a rerun without LEDGER_STATE_DIR keeps the installed one", () => {
  const own = join(base, "own-state");
  ok({ LEDGER_STATE_DIR: own });
  ok();
  expect(strings(readFileSync(plist, "utf8"), "LEDGER_STATE_DIR")).toEqual([own]);
});

const record = () => join(code, ".ledger-state-dir");
/** A program started from the checkout the way a hook starts it: no LEDGER_STATE_DIR. */
function fromCheckout(argv: string[], env: Record<string, string> = {}, stdin = "") {
  const r = Bun.spawnSync(argv.map((a) => (a.startsWith("app/") || a.startsWith("scripts/") ? join(code, a) : a)), { cwd: base, env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, ...env }, stdin: Buffer.from(stdin), stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}
const count = (dir: string, table: string) => Number(bunRun(`console.log(store.rows(${JSON.stringify(join(dir, table))}).length)`));

test("code started from the checkout without LEDGER_STATE_DIR follows the installed serve's store", () => {
  oldAgent();
  seed(code, "kept");
  const budget = { GH_BUDGET_DIR: join(base, "budget"), GH_BUDGET_PER_AGENT: "1" };
  const gate = () => fromCheckout([process.execPath, "app/src/gh-budget.ts", "gate", "repro"], budget).code;
  expect([gate(), gate()]).toEqual([0, 75]);
  expect(count(code, "gh_budget")).toBe(1);

  ok();
  expect(readFileSync(record(), "utf8")).toBe(`${state}\n`);
  expect(existsSync(join(root, ".ledger-state-dir"))).toBe(false);
  expect(gate()).toBe(75);
  const hook = fromCheckout([process.execPath, "app/src/wait-nudge.ts", "stop-hook"], {}, JSON.stringify({ last_assistant_message: "deploy の完了を待ちます" }));
  expect(JSON.parse(hook.out).decision).toBe("block");
  expect([count(state, "gh_budget"), count(state, "wait_declared")]).toEqual([2, 1]);
  expect([count(code, "gh_budget"), count(code, "wait_declared")]).toEqual([1, 0]);

  seed(state, "later");
  expect(fromCheckout([process.execPath, "app/src/lib/store.ts", "rows", "probe"]).out).toBe('{"event":"kept"}\n{"event":"later"}\n');
  expect(fromCheckout([process.execPath, "app/src/lib/paths.ts"]).out).toBe(`${state}\n`);
  const main = join(home, "ghq/example-org/r");
  mkdirSync(join(main, ".git"), { recursive: true });
  const guard = fromCheckout([process.execPath, "app/src/checkout-guard.ts"], { LEDGER_JOB: "1" }, JSON.stringify({ tool_name: "Bash", tool_input: { command: "git commit -m x" }, cwd: main }));
  expect(JSON.parse(guard.out).hookSpecificOutput.permissionDecision).toBe("deny");
  expect(count(state, "shared_checkout")).toBe(1);
  // Only the default path is under test here: the stand-in for DuckDB prints the statement that attaches the store.
  script("duckdb", `case "$*" in *duckdb_extensions*) echo true;; *) echo "$*";; esac`);
  const rfq = (env = {}) => fromCheckout(["/usr/bin/env", "bash", "scripts/rfq.sh", "SELECT 1"], env).out;
  expect(rfq()).toContain(`ATTACH '${state}/${store.DB_FILE}'`);
  // Set but empty is not unset: it names the checkout's own store.
  expect(rfq({ LEDGER_STATE_DIR: "" })).toContain(`ATTACH '${code}/${store.DB_FILE}'`);
  bunRun(`store.rows(${JSON.stringify(join(state, "pull_requests"))})`);
  const flow = fromCheckout([process.execPath, "scripts/flow-efficiency.ts"]);
  expect(flow).toMatchObject({ code: 0 });
  expect(flow.out).toContain("n=0");
});

test("without a plist the record says where the data is", () => {
  const own = join(base, "own-state");
  ok({ LEDGER_STATE_DIR: own });
  seed(own, "live");
  rmSync(plist);
  ok();
  expect(strings(readFileSync(plist, "utf8"), "LEDGER_STATE_DIR")).toEqual([own]);
  rmSync(plist);
  ok({ LEDGER_STATE_DIR: state });
  expect(events(state)).toBe("live");
  expect(readFileSync(record(), "utf8")).toBe(`${state}\n`);
});

test("a failed install puts the record back, or removes the one it made", () => {
  oldAgent();
  seed(code, "kept");
  expect(install({ FAIL_BOOTSTRAP: "1" }).code).not.toBe(0);
  expect(readdirSync(code).filter((f) => f.startsWith(".ledger"))).toEqual([]);
  ok();
  const other = join(base, "other-state");
  expect(install({ FAIL_BOOTSTRAP: "1", LEDGER_STATE_DIR: other }).code).not.toBe(0);
  expect(existsSync(join(other, `${store.DB_FILE}.failed-install`))).toBe(true);
  expect(readFileSync(record(), "utf8")).toBe(`${state}\n`);
  expect(readdirSync(code).filter((f) => f.startsWith(".ledger"))).toEqual([".ledger-state-dir"]);
});

test("two live stores are not chosen between", () => {
  const before = oldAgent();
  seed(code, "live");
  mkdirSync(state, { recursive: true });
  seed(state, "other");
  expect(install().err).toContain("also exists");
  expect(readFileSync(plist, "utf8")).toBe(before);
  expect(events(state)).toBe("other");
});

for (const fail of ["FAIL_BUILD", "FAIL_SWAP", "FAIL_BOOTSTRAP"]) {
  test(`${fail}: the previous copy, agent and store stay`, () => {
    ok();
    // Back to an agent on the checkout's store, so that this run also migrates.
    renameSync(state, `${state}.gone`);
    const before = oldAgent();
    seed(code, "kept");
    writeFileSync(join(code, "app/dist/index.html"), "broken");
    const r = install({ [fail]: "1" });
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("the previous installation was kept");
    expect(readFileSync(join(root, "app/dist/index.html"), "utf8")).toBe("built");
    expect(existsSync(`${root}.staging`)).toBe(false);
    expect(readFileSync(plist, "utf8")).toBe(before);
    expect(loaded()).toEqual(["com.test.reviewctl-serve"]);
    expect(events(code)).toBe("kept");
    // Nothing left behind blocks the next run.
    ok();
    expect(readFileSync(join(root, "app/dist/index.html"), "utf8")).toBe("broken");
    expect(events(state)).toBe("kept");
  });
}

test("a store whose worker still runs is not moved", () => {
  const url = "https://github.com/example-org/r/pull/1";
  bunRun(`store.setMap(${JSON.stringify(join(code, "queue"))}, { [${JSON.stringify(url)}]: { url: ${JSON.stringify(url)}, state: "running", pid: 4242 }, b: { url: "b", state: "waiting", pid: 4243 } })`);
  const file = join(code, store.DB_FILE);
  expect(runningWorkers(file, (pid) => (pid === 4242 ? `claude -p ${url}` : "b"))).toEqual([url]);
  expect(runningWorkers(file, () => "")).toEqual([]);
  // The real thing: a live process whose command line names the job.
  const worker = Bun.spawn(["/bin/sh", "-c", "sleep 30; :", url]);
  // A sandbox may refuse to start the setuid ps; only there does a stand-in answer the same call.
  if (!canRunPs()) script("ps", `[ "$*" = "-ww -o command= -p ${worker.pid}" ] && kill -0 ${worker.pid} && echo '/bin/sh -c sleep ${url}'`);
  try {
    bunRun(`store.setMap(${JSON.stringify(join(code, "queue"))}, { [${JSON.stringify(url)}]: { url: ${JSON.stringify(url)}, state: "running", pid: ${worker.pid} } })`);
    expect(install().err).toContain("workers still write to");
    expect(existsSync(root)).toBe(false);
  } finally { worker.kill(); }
});

test("the installed copy serves the migrated store with the checkout gone", async () => {
  oldAgent();
  seed(code, "kept");
  ok();
  renameSync(code, `${code}-gone`);
  rmSync(join(base, "private-extensions"), { recursive: true });
  const free = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = String(free.port);
  await free.stop(true);
  const xml = readFileSync(plist, "utf8");
  const argv = strings(xml, "ProgramArguments").map((a) => (a === "8765" ? port : a));
  const serve = Bun.spawn(argv, { cwd: strings(xml, "WorkingDirectory")[0], env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, LEDGER_STATE_DIR: strings(xml, "LEDGER_STATE_DIR")[0]! }, stdout: "ignore", stderr: "pipe" });
  try {
    let body: string | undefined;
    for (const end = Date.now() + 15_000; body === undefined && serve.exitCode === null && Date.now() < end; await Bun.sleep(50))
      body = await fetch(`http://127.0.0.1:${port}/`).then((r) => r.text(), () => undefined);
    if (body === undefined) throw new Error(`serve did not start: ${serve.exitCode !== null ? await new Response(serve.stderr).text() : "timeout"}`);
    expect(body).toBe("built");
    expect((await fetch(`http://127.0.0.1:${port}/api/queue`)).status).toBe(200);
  } finally {
    serve.kill();
    await serve.exited;
  }
  expect(events(state)).toBe("kept");
  expect(existsSync(join(root, store.DB_FILE))).toBe(false);
});
