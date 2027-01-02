import { describe, expect, it } from "bun:test";
import { QUIET_MS } from "./tasks.ts";
import { due, jobs, sameProcess } from "./scheduler.ts";

const at = (iso: string) => Date.parse(iso);
const cfg = { timezone: "Asia/Tokyo" };

describe("jobs", () => {
  it("lists the built-in syncs and applies overrides, disables and additions", () => {
    expect(jobs({}).map((j) => j.name)).toEqual(["request-sync", "direct-sync", "mention-sync", "task-sync", "issue-sync", "team-poller", "decide-gh", "code-sync", "dream"]);
    const js = jobs({ disabled_jobs: ["review-decide-gh"], jobs: { "task-sync": { every_seconds: 300 }, "team-poller": { enabled: false }, mine: { cmd: ["bun:app/src/x.ts"], every_seconds: 120 } } });
    expect(js.find((j) => j.name === "task-sync")!.everyMs).toBe(300_000);
    expect(js.some((j) => j.name === "team-poller" || j.name === "decide-gh")).toBe(false);
    expect(js.find((j) => j.name === "mine")).toMatchObject({ everyMs: 120_000, log: "job-mine" });
  });
  it("fits ordinary conversation detection and quiet time within five minutes", () => {
    expect(jobs({}).find(j => j.name === "task-sync")!.everyMs! + QUIET_MS).toBeLessThanOrEqual(5 * 60_000);
  });
  it("keeps following Issue closes where the agent task sync is disabled", () => {
    const names = jobs({ disabled_jobs: ["review-task-sync"] }).map((j) => j.name);
    expect(names).not.toContain("task-sync");
    expect(names).toContain("issue-sync");
  });
  it("drops an addition with no schedule", () => {
    expect(jobs({ jobs: { bare: { cmd: ["x"] } } }).some((j) => j.name === "bare")).toBe(false);
  });
});

describe("due", () => {
  const [poller] = jobs(cfg).filter((j) => j.name === "team-poller");
  const own = { cmd: ["x"], every_runs: 100 };
  const batch = jobs({ ...cfg, jobs: { batch: own } }).find((j) => j.name === "batch")!;
  it("runs interval jobs on their cadence at any hour", () => {
    const noon = at("2026-12-15T03:00:00Z"); // 12:00 JST
    expect(due(poller!, noon - 30_000, noon, cfg)).toBe(false);
    expect(due(poller!, noon - 60_000, noon, cfg)).toBe(true);
    expect(due(poller!, 0, at("2026-12-15T13:00:00Z"), cfg)).toBe(true); // 22:00 JST
  });
  it("runs a run-count job after that many worker runs, any hour", () => {
    const t = at("2026-12-15T15:00:00Z"); // 00:00 JST
    expect(due(batch, 0, t, cfg, 99)).toBe(false);
    expect(due(batch, 0, t, cfg, 100)).toBe(true);
    expect(jobs({ jobs: { dream: { every_runs: 20 } } }).find((j) => j.name === "dream")!.everyRuns).toBe(20);
  });
  it("runs a daily job once in its hour", () => {
    const daily = jobs({ ...cfg, jobs: { dream: { at_hour: 21 } } }).find((j) => j.name === "dream")!;
    const t = at("2026-12-15T12:05:00Z"); // 21:05 JST
    expect(due(daily, 0, t, cfg)).toBe(true);
    expect(due(daily, at("2026-12-15T12:00:30Z"), t, cfg)).toBe(false);
    expect(due(daily, at("2026-12-14T12:00:30Z"), t, cfg)).toBe(true);
    expect(due(daily, 0, at("2026-12-15T11:05:00Z"), cfg)).toBe(false);
  });
});

it("checks the command and launch time even on scheduler rows without extra identity fields", () => {
  const started = "Thu Jan  1 12:00:00 2026";
  const last = Date.parse(started) + 550;
  const args = ["/path/bun", "/repo/tasks.ts", "sync"];
  expect(sameProcess(started + " " + args.join(" "), args, last)).toBe(true);
  expect(sameProcess(started + " bun /repo/tasks.ts sync", args, last)).toBe(true);
  expect(sameProcess(started + " /path/browser", args, last)).toBe(false);
  expect(sameProcess(started + " " + args.join(" ") + " --phase mention", args, last)).toBe(false);
  expect(sameProcess(started + " " + args.join(" "), args, last - 60000)).toBe(false);
});

import { supervisedCommand } from "./scheduler.ts";
it("keeps a deadline outside serve, with no restored PID as the signal target", async () => {
  const argv = [process.execPath, "-e", "console.log('child started');setInterval(()=>{},1000)"];
  const normal = supervisedCommand(argv, process.execPath);
  expect(normal.slice(2, 4)).toEqual(["--supervise", "1800000"]);
  const bounded = Bun.spawn(supervisedCommand(argv, process.execPath, 300), { stdout: "pipe", stderr: "pipe", timeout: 3500 });
  expect(await new Response(bounded.stdout).text()).toContain("child started");
  expect(await bounded.exited).not.toBe(0);
  expect(bounded.signalCode).toBeNull();
  const success = Bun.spawn(supervisedCommand([process.execPath, "-e", "process.exit(0)"], process.execPath));
  expect(await success.exited).toBe(0);
});
