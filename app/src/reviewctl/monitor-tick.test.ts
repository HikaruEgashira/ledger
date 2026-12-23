import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReviewCtlError } from "../lib/util.ts";
import { monitorOrder, monitorTick } from "./commands.ts";
import { GhTimeout, newRow, readLedger, writeLedger } from "./core.ts";
import { CHUNK, readCache } from "./monitor-cache.ts";

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const urls = Array.from({ length: CHUNK * 3 }, (_, i) => `https://github.com/example-org/x/pull/${1000 + i}`);
const live = (url: string) => ({ url, state: "OPEN", baseRefOid: "a".repeat(40), headRefOid: "b".repeat(40), checks: [], isDraft: false });
const same = (list: string[]) => Object.fromEntries(list.map((u) => [u, "x"]));

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "monitor-"));
  dirs.push(dir);
  const ledger = join(dir, "pull_requests");
  writeLedger(ledger, urls.map((u) => ({ ...newRow(u, 50), status: "queued" })));
  const synced = () => readLedger(ledger).filter((r) => r.last_synced_at).length;
  return { ledger, synced, cached: () => Object.keys(readCache(join(dir, "monitor_view_cache"))).length };
}

describe("monitorTick", () => {
  it("saves each chunk before fetching the next, so a restart loses only the chunk in flight", () => {
    const { ledger, synced } = setup();
    let n = 0;
    expect(() => monitorTick(ledger, (u) => {
      if (n++ === CHUNK) throw new TypeError("killed");
      return live(u);
    }, same)).toThrow("killed");
    expect(synced()).toBe(CHUNK);
  });

  it("keeps cached rows an outage kept it from reaching", () => {
    const { ledger, cached } = setup();
    monitorTick(ledger, live, same);
    expect(cached()).toBe(urls.length);
    const moved = (list: string[]) => Object.fromEntries(list.map((u) => [u, "y"]));
    const events = monitorTick(ledger, () => { throw new ReviewCtlError("HTTP 502"); }, moved);
    expect(events.map((e) => e.event)).toEqual(["SYNC_UNAVAILABLE"]);
    expect(cached()).toBe(urls.length);
  });

  it("views nothing again while every fingerprint holds", () => {
    const { ledger, synced } = setup();
    const views: string[] = [];
    const view = (u: string) => (views.push(u), live(u));
    monitorTick(ledger, view, same);
    monitorTick(ledger, view, same);
    expect(views).toHaveLength(urls.length);
    expect(synced()).toBe(urls.length);
  });

  it("stops after two stalled chunks", () => {
    const { ledger } = setup();
    let views = 0;
    monitorTick(ledger, () => { views++; throw new GhTimeout("gh pr view timed out"); }, same);
    expect(views).toBe(2 * 2 * 2);
  });

  it("orders pending CI first, then the longest unsynced, and stalled rows last", () => {
    const row = (url: string, last_synced_at: string, extra = {}) => ({ url, last_synced_at, ...extra });
    expect(monitorOrder([
      row("stalled", "1", { last_error: "gh pr view timed out" }),
      row("new", "3"),
      row("old", "2"),
      row("pending", "4", { live: { checks: [{ name: "test", state: "pending" }] } }),
    ]).map((r) => r.url)).toEqual(["pending", "old", "new", "stalled"]);
  });
});
