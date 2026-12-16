import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import * as store from "./lib/store.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { audit, errorClass, retro, runnerStats } from "./daily-retro.ts";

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
      audit: { loops: [], sessions: [] },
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

  it("flags URLs restarted on the same inputs and samples their sessions first", () => {
    const st = (url: string, i: number, updated = "u") => ({ event: "start", at: `2026-12-16T0${i}:00:00Z`, url, kind: "task", provider: "codex", session_id: `${url}${i}`, head: "h", updated });
    const a = audit([st("a", 1), st("a", 2), st("a", 3), st("b", 1), st("b", 2, "v"), st("b", 3, "w"), st("c", 4), { event: "exit", at: "2026-12-16T05:00:00Z", url: "c", session_id: "c4", exit_code: 0 }], 3, 4);
    expect(a.loops.map((l) => [l.url, l.no_progress])).toEqual([["a", true], ["b", false]]);
    expect(a.sessions.map((s) => s.session_id)).toEqual(["a3", "b3", "a2", "b2"]);
    expect(audit([st("c", 4), { event: "exit", at: "x", url: "c", session_id: "c4", exit_code: 0 }]).sessions[0]!.exit_code).toBe(0);
  });
});
