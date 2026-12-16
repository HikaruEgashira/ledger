import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import * as store from "./lib/store.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { errorClass, retro, runnerStats, timeline } from "./daily-retro.ts";

describe("daily retro", () => {
  it("normalizes error classes", () => {
    expect(errorClass("\x1b[31mfail\x1b[0m at 12:34:56.789 /pull/12 sha " + "a".repeat(40) + " x42")).toBe(
      "fail at # # sha # x#",
    );
  });

  it("aggregates new log lines and ledger rows, resuming from offset", () => {
    const root = mkdtempSync(join(tmpdir(), "retro-"));
    mkdirSync(join(root, "logs"));
    const log = join(root, "logs/reviewctl-serve.log");
    writeFileSync(log, '{"event":"old"}\n');
    store.setRows(join(root, "pull_requests"), [{ status: "queued" }, { status: "queued", last_error: "boom 7" }, { status: "completed" }]);
    const now = new Date(2026, 10, 3, 9);
    retro(root, now);
    appendFileSync(log, 'garbage\n{"event":"tick","url":"u1"}\n{"event":"fail","url":"u1","error":"bad 12"}\n[1]\n');
    const out = retro(root, now);
    expect(store.map(join(root, "retro_summaries"))["2026-11-03 09:00"]).toEqual(out);
    expect(out).toEqual({
      date: "2026-11-03",
      events: { tick: 1, fail: 1 },
      event_errors: { "fail: bad #": 1 },
      noisiest_prs: { u1: 2 },
      ledger_status: { queued: 2, completed: 1 },
      ledger_last_errors: { "boom #": 1 },
      runners: {},
      timeline: {},
    });
  });

  it("counts starts per item by kind and runner", () => {
    const s = runnerStats([
      { event: "start", url: "a", kind: "task", provider: "codex" },
      { event: "start", url: "a", kind: "task", provider: "codex" },
      { event: "exit", url: "a", kind: "task", provider: "codex", exit_code: 0 },
      { event: "start", url: "b" },
    ]);
    expect(s["task/codex"]).toEqual({ starts: 2, items: 1, starts_per_item: 2, ok: 1, exits: 1 });
    expect(s["review/unknown"]!.starts).toBe(1);
  });

  it("orders each URL's runs for the auditor", () => {
    const t = timeline([
      { event: "exit", at: "2026-12-16T02:00:00Z", url: "a", session_id: "s1", exit_code: 0 },
      { event: "start", at: "2026-12-16T01:00:00Z", url: "a", kind: "task", provider: "codex", session_id: "s1", head: "h" },
    ]);
    expect(t.a!.map((r) => [r.event, r.kind])).toEqual([["start", "task"], ["exit", "review"]]);
  });
});
