import { describe, expect, it } from "bun:test";
import { due, jobs } from "./scheduler.ts";

const at = (iso: string) => Date.parse(iso);
const cfg = { active_hours_start: 9, active_hours_end: 21, active_hours_tz: "Asia/Tokyo" };

describe("jobs", () => {
  it("lists the built-in syncs and applies overrides, disables and additions", () => {
    expect(jobs({}).map((j) => j.name)).toEqual(["request-sync", "direct-sync", "mention-sync", "task-sync", "team-poller", "decide-gh", "retro"]);
    const js = jobs({ disabled_jobs: ["review-decide-gh"], jobs: { "task-sync": { every_seconds: 300 }, retro: { enabled: false }, mine: { cmd: ["bun:app/src/x.ts"], every_seconds: 120 } } });
    expect(js.find((j) => j.name === "task-sync")!.everyMs).toBe(300_000);
    expect(js.some((j) => j.name === "retro" || j.name === "decide-gh")).toBe(false);
    expect(js.find((j) => j.name === "mine")).toMatchObject({ everyMs: 120_000, log: "job-mine" });
  });
  it("drops an addition with no schedule", () => {
    expect(jobs({ jobs: { bare: { cmd: ["x"] } } }).some((j) => j.name === "bare")).toBe(false);
  });
});

describe("due", () => {
  const [poller] = jobs(cfg).filter((j) => j.name === "team-poller");
  const retro = jobs(cfg).find((j) => j.name === "retro")!;
  it("runs interval jobs on their cadence, inside active hours when asked", () => {
    const noon = at("2026-12-15T03:00:00Z"); // 12:00 JST
    expect(due(poller!, noon - 30_000, noon, cfg)).toBe(false);
    expect(due(poller!, noon - 60_000, noon, cfg)).toBe(true);
    expect(due(poller!, 0, at("2026-12-15T13:00:00Z"), cfg)).toBe(false); // 22:00 JST
  });
  it("runs the retro after every 100 worker runs, any hour", () => {
    const t = at("2026-12-15T15:00:00Z"); // 00:00 JST
    expect(due(retro, 0, t, cfg, 99)).toBe(false);
    expect(due(retro, 0, t, cfg, 100)).toBe(true);
    expect(jobs({ jobs: { retro: { every_runs: 20 } } }).find((j) => j.name === "retro")!.everyRuns).toBe(20);
  });
  it("runs a daily job once in its hour", () => {
    const daily = jobs({ ...cfg, jobs: { retro: { at_hour: 21 } } }).find((j) => j.name === "retro")!;
    const t = at("2026-12-15T12:05:00Z"); // 21:05 JST
    expect(due(daily, 0, t, cfg)).toBe(true);
    expect(due(daily, at("2026-12-15T12:00:30Z"), t, cfg)).toBe(false);
    expect(due(daily, at("2026-12-14T12:00:30Z"), t, cfg)).toBe(true);
    expect(due(daily, 0, at("2026-12-15T11:05:00Z"), cfg)).toBe(false);
  });
});
