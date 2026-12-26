// LEDGER_STATE_DIR separates runtime data from the code: a serve whose checkout it cannot write must still work.
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { stateNote } from "./lib/extensions.ts";
import { CODE_ROOT, STATE_DIR_RECORD, STATE_ROOT, stateEnv, stateRoot } from "./lib/paths.ts";
import * as store from "./lib/store.ts";
import { queuePath, readQueue, tick } from "./queue.ts";
import { DEFAULT_LEDGER, resolveArtifactPath } from "./reviewctl/core.ts";
import { builtins, tick as tickJobs } from "./scheduler.ts";
import { AUTHORED_LEDGER } from "./authored-prs.ts";
import { TASK_LEDGER } from "./tasks.ts";

const REPO = resolve(import.meta.dir, "../..");
const temp: string[] = [];
const dir = (name: string) => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), `state-dir-${name}-`)));
  temp.push(d);
  return d;
};
afterAll(() => temp.forEach((d) => rmSync(d, { recursive: true, force: true })));

/** A gh that fails at once: serve probes it at startup, and the real one needs the network and the user's HOME. */
const fakeGh = (bin: string) => writeFileSync(join(bin, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });

/** Every file under `root` with its size and mtime: any write shows. */
const files = (root: string) => (readdirSync(root, { recursive: true }) as string[]).sort()
  .map((f) => { const s = statSync(join(root, f)); return `${f} ${s.isDirectory() ? "dir" : `${s.size} ${s.mtimeMs}`}`; });
async function until(ok: () => boolean | Promise<boolean>, ms = 15_000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(50)) if (await ok()) return true;
  return false;
}

describe("paths", () => {
  it("keeps the store in the checkout when the variable is unset or empty", () => {
    const code = dir("plain");
    expect(stateRoot({}, code)).toBe(code);
    expect(stateRoot({ LEDGER_STATE_DIR: "" }, code)).toBe(code);
    expect(CODE_ROOT).toBe(REPO);
    expect([DEFAULT_LEDGER, AUTHORED_LEDGER, TASK_LEDGER]).toEqual(["pull_requests", "authored_prs", "tasks"].map((t) => join(STATE_ROOT, t)));
    expect(stateEnv(REPO)).toEqual({ LEDGER_STATE_DIR: "" });
    expect(stateNote(REPO)).toBe("");
  });
  it("takes the variable, then the installer's record, then the checkout", () => {
    const code = dir("recorded");
    writeFileSync(join(code, STATE_DIR_RECORD), "/var/lib/recorded state/\n");
    expect(stateRoot({}, code)).toBe("/var/lib/recorded state");
    expect(stateRoot({ LEDGER_STATE_DIR: "/var/lib/ledger" }, code)).toBe("/var/lib/ledger");
  });
  it("gives a child its parent's store even when the checkout has a record", () => {
    const code = dir("child");
    writeFileSync(join(code, STATE_DIR_RECORD), "/var/lib/recorded\n");
    for (const state of [code, "/var/lib/recorded", "/var/lib/ledger"]) expect(stateRoot(stateEnv(state, code), code)).toBe(state);
  });
  it("refuses a record it cannot use instead of falling back to the old store", () => {
    const code = dir("broken");
    for (const text of ["", "\n", "state\n"]) {
      writeFileSync(join(code, STATE_DIR_RECORD), text);
      expect(() => stateRoot({}, code)).toThrow(`${STATE_DIR_RECORD} must be an absolute path`);
    }
  });
  it("tests run on a store of their own, not the one this checkout resolves to", () => {
    expect(STATE_ROOT).toBe(process.env.LEDGER_STATE_DIR!);
    expect(STATE_ROOT.startsWith(join(realpathSync(tmpdir()), "ledger-test-state-"))).toBe(true);
  });
  it("takes an absolute directory only", () => {
    expect(stateRoot({ LEDGER_STATE_DIR: "/var/lib/ledger/" })).toBe("/var/lib/ledger");
    expect(() => stateRoot({ LEDGER_STATE_DIR: "state" })).toThrow("must be an absolute path");
  });
  it("tells workers where the runtime paths are once they are not in the checkout", () => {
    expect(stateNote("/state", "/code")).toContain("under /state; run its commands from /code");
  });
  it("resolves review artifacts in the state directory", () => {
    const state = dir("artifact");
    expect(resolveArtifactPath("review-artifacts/a.json", state)).toEqual([join(state, "review-artifacts/a.json"), "review-artifacts/a.json"]);
  });
});

describe("a checkout apart from its state", () => {
  let code: string, bin: string, before: string[];
  beforeAll(() => {
    code = dir("code");
    bin = dir("bin");
    fakeGh(bin);
    for (const p of ["app/src", "app/webui", "packages/core/src", "skills"]) cpSync(join(REPO, p), join(code, p), { recursive: true });
    cpSync(join(REPO, "packages/core"), join(code, "app/node_modules/@hikae/ledger-core"), { recursive: true, filter: (f) => !f.includes("/core/node_modules") });
    writeFileSync(join(code, "app/src/probe.ts"), [
      'import { join } from "node:path";',
      'import { STATE_ROOT } from "./lib/paths.ts";',
      'import * as store from "./lib/store.ts";',
      'store.append(join(STATE_ROOT, "probe"), { event: "probe", cwd: process.cwd() });',
      'console.log("probe ran");',
    ].join("\n"));
    mkdirSync(join(code, "config"));
    const off = ["request-sync", "direct-sync", "mention-sync", "task-sync", "issue-sync", "team-poller", "decide-gh", "code-sync", "tiers"];
    writeFileSync(join(code, "config/config.toml"),
      `disabled_jobs = ${JSON.stringify(off.map((j) => `review-${j}`))}\n[jobs.probe]\ncmd = ["bun:app/src/probe.ts"]\nevery_seconds = 3600\n`);
    before = files(code);
  });
  const env = (state?: string) => ({ PATH: `${bin}:${process.env.PATH}`, HOME: dir("home"), ...(state ? { LEDGER_STATE_DIR: state } : {}) });
  const cli = (state: string, script: string, ...args: string[]) => {
    const r = Bun.spawnSync([process.execPath, "--no-install", join(code, script), ...args], { cwd: code, env: env(state), stdout: "pipe", stderr: "pipe" });
    expect(r.stderr.toString()).toBe("");
    return r.stdout.toString();
  };

  it("serve and its scheduled job write the store and logs only to the state directory", async () => {
    const state = join(dir("serve"), "not/made/yet");
    const free = Bun.serve({ port: 0, fetch: () => new Response() });
    const port = free.port;
    await free.stop(true);
    const serve = Bun.spawn([process.execPath, "--no-install", join(code, "app/src/server.ts"), "--port", String(port)], { cwd: code, env: env(state), stdout: "ignore", stderr: "pipe" });
    try {
      const log = join(state, "logs/job-probe.log");
      const ran = await until(() => serve.exitCode !== null || (existsSync(log) && readFileSync(log, "utf8").includes("probe ran")));
      if (!ran || serve.exitCode !== null) throw new Error(`serve did not run the job: ${serve.exitCode !== null ? await new Response(serve.stderr).text() : "timeout"}`);
      expect((await fetch(`http://127.0.0.1:${port}/api/queue`)).status).toBe(200);
    } finally {
      serve.kill();
      await serve.exited;
    }
    expect(existsSync(join(state, store.DB_FILE))).toBe(true);
    // The job ran the code's script in the code directory, and its row is in the store serve uses.
    expect(store.rows(join(state, "probe"))).toEqual([{ event: "probe", cwd: code }]);
    expect(store.doc<any>(join(state, "scheduler"), {}).last.probe).toBeGreaterThan(0);
    expect(files(code)).toEqual(before);
  }, 30_000);

  it("serve stops its running gh probe when it is terminated", async () => {
    const state = dir("probe"), slow = dir("slow-bin"), pidFile = join(slow, "pid");
    writeFileSync(join(slow, "gh"), `#!/bin/sh\necho $$ > '${pidFile}'\nexec sleep 60\n`, { mode: 0o755 });
    const free = Bun.serve({ port: 0, fetch: () => new Response() });
    const port = free.port;
    await free.stop(true);
    const serve = Bun.spawn([process.execPath, "--no-install", join(code, "app/src/server.ts"), "--port", String(port)], { cwd: code, env: { ...env(state), PATH: `${slow}:${process.env.PATH}` }, stdout: "ignore", stderr: "ignore" });
    const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    let pid = 0;
    try {
      expect(await until(() => existsSync(pidFile) && (pid = Number(readFileSync(pidFile, "utf8"))) > 0)).toBe(true);
      serve.kill();
      await serve.exited;
      expect(await until(() => !alive(pid), 3_000)).toBe(true);
    } finally {
      serve.kill("SIGKILL");
      if (pid && alive(pid)) process.kill(pid, "SIGKILL");
    }
  }, 30_000);

  it("the CLIs serve starts read the same store", () => {
    const state = dir("cli");
    store.setRows(join(state, "pull_requests"), []);
    store.append(join(state, "probe"), { event: "seed" });
    expect(JSON.parse(cli(state, "app/src/reviewctl/cli.ts", "validate"))).toMatchObject({ ledger: join(state, "pull_requests"), records: 0 });
    expect(cli(state, "app/src/lib/store.ts", "rows", "probe")).toBe('{"event":"seed"}\n');
    cli(state, "app/src/authored-prs.ts", "list");
    cli(state, "app/src/tasks.ts", "list");
    expect(files(code)).toEqual(before);
  });

  it("a scheduled job writes to its parent's store in the checkout, not to the recorded one", async () => {
    const own = dir("job-code"), other = dir("job-recorded");
    cpSync(code, own, { recursive: true });
    writeFileSync(join(own, STATE_DIR_RECORD), `${other}\n`);
    // The test process has a LEDGER_STATE_DIR of its own, which the job must not inherit either.
    expect(tickJobs(own, { jobs: { probe: { cmd: ["bun:app/src/probe.ts"], every_seconds: 3600 } }, disabled_jobs: builtins({}).map((j) => `review-${j.name}`) }, Date.now(), process.execPath, own)).toEqual(["probe"]);
    expect(await until(() => store.rows(join(own, "probe")).length > 0)).toBe(true);
    expect(store.rows(join(own, "probe"))).toEqual([{ event: "probe", cwd: own }]);
    expect(readdirSync(other)).toEqual([]);
  }, 30_000);

  it("a queue worker starts in the code directory with the state directory in its environment", async () => {
    const state = dir("queue"), own = dir("queue-code");
    const url = "https://github.com/example-org/r/pull/1";
    mkdirSync(join(own, "config"));
    mkdirSync(join(own, "app/src"), { recursive: true });
    const gh = join(own, "gh");
    writeFileSync(gh, `#!/bin/sh\necho '{"core":{"remaining":5000,"limit":5000,"reset":9999999999},"graphql":{"remaining":5000,"limit":5000,"reset":9999999999}}'\n`, { mode: 0o755 });
    writeFileSync(join(own, "config/config.toml"), `gh_path = ${JSON.stringify(gh)}\nworker_command = ["/bin/sh", "-c", 'echo "$LEDGER_STATE_DIR $PWD"; exit 1', "review"]\n`);
    writeFileSync(join(own, "app/src/review-context.ts"), "console.log(process.env.LEDGER_STATE_DIR)");
    const was = files(own);
    store.setDoc(join(state, "worker_readiness"), { ready: true, checked_at: "", blockers: [] });
    const rows = [{ url, status: "queued", relevance: { verdict: "relevant" }, intake: { scope: "s", head_sha: "h" } }];
    expect(tick(state, rows, 0, [], [], [], own).map((j) => j.url)).toEqual([url]);
    expect(await until(() => readQueue(state)[url]?.exit_code != null)).toBe(true);
    expect(readFileSync(join(state, "logs/review-poller/worker.log"), "utf8")).toBe(`${state} ${own}\n`);
    expect(store.mtime(queuePath(state))).toBeGreaterThan(0);
    expect(files(own)).toEqual(was);
  });
});

describe("an installed copy the user cannot write", () => {
  const chmodAll = (root: string, dirMode: number, fileMode: number) => {
    const all = (readdirSync(root, { recursive: true }) as string[]).map((f) => join(root, f));
    for (const p of [root, ...all]) chmodSync(p, statSync(p).isDirectory() ? dirMode : fileMode);
  };
  it("`bun run serve` serves the built dist without an install, a build or a git update", async () => {
    const code = dir("installed"), state = dir("installed-state"), bin = dir("installed-bin"), calls = join(bin, "calls");
    for (const p of ["app/src", "app/webui", "app/package.json", "app/bun.lock", "packages/core/src", "skills"]) cpSync(join(REPO, p), join(code, p), { recursive: true });
    cpSync(join(REPO, "packages/core"), join(code, "app/node_modules/@hikae/ledger-core"), { recursive: true, filter: (f) => !f.includes("/core/node_modules") });
    mkdirSync(join(code, "app/dist"));
    writeFileSync(join(code, "app/dist/index.html"), "prebuilt");
    // code-sync stays on: the copy has no .git, so it must have nothing to do.
    mkdirSync(join(code, "config"));
    const off = ["request-sync", "direct-sync", "mention-sync", "task-sync", "issue-sync", "team-poller", "decide-gh", "tiers"];
    writeFileSync(join(code, "config/config.toml"), `disabled_jobs = ${JSON.stringify(off.map((j) => `review-${j}`))}\n`);
    // Every bun the script starts and every git call is recorded, then run for real.
    writeFileSync(calls, "");
    fakeGh(bin);
    for (const [name, real] of [["bun", process.execPath], ["git", Bun.which("git")!]])
      writeFileSync(join(bin, name!), `#!/bin/sh\necho "${name} $*" >> '${calls}'\nexec '${real}' "$@"\n`, { mode: 0o755 });
    const free = Bun.serve({ port: 0, fetch: () => new Response() });
    const port = free.port;
    await free.stop(true);
    chmodAll(code, 0o555, 0o444);
    const before = files(code);
    const serve = Bun.spawn([process.execPath, "run", "serve", "--port", String(port)], {
      cwd: join(code, "app"), env: { PATH: `${bin}:${process.env.PATH}`, HOME: dir("home"), LEDGER_STATE_DIR: state }, stdout: "ignore", stderr: "pipe", detached: true,
    });
    try {
      const log = join(state, "logs/review-code-sync.log");
      const ran = await until(() => serve.exitCode !== null || (existsSync(log) && readFileSync(log, "utf8") !== ""));
      if (!ran || serve.exitCode !== null) throw new Error(`serve did not run code-sync: ${serve.exitCode !== null ? await new Response(serve.stderr).text() : "timeout"}`);
      expect(readFileSync(log, "utf8")).toBe("not_a_checkout\n");
      expect(readFileSync(join(state, "logs/review-code-sync.error.log"), "utf8")).toBe("");
      expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe("prebuilt");
    } finally {
      // The whole group: `bun run` starts the server as its child.
      try { process.kill(-serve.pid, "SIGTERM"); } catch {}
      await serve.exited;
      chmodAll(code, 0o755, 0o644);
    }
    const made = readFileSync(calls, "utf8").trim().split("\n");
    expect(made.filter((c) => c.startsWith("bun "))).toEqual([`bun --no-install src/server.ts --port ${port}`]);
    expect(made.filter((c) => /^git .*\b(fetch|merge|pull|checkout|reset)\b/.test(c))).toEqual([]);
    expect(files(code)).toEqual(before);
  }, 30_000);
});
