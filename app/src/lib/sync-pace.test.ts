import { expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_GAP_MS, nextPace, writePace } from "./sync-pace.ts";
import { syncHold, backedClaims, syncCommand } from "../tasks.ts";
import { pauseProvider } from "../queue.ts";

it("widens the gap while nothing arrives and returns to the job's cadence on a new item", () => {
  let p = nextPace(undefined, false, 0, "mention");
  expect(p.next_at).toBe(2 * 60_000);
  for (let i = 0; i < 20; i++) p = nextPace(p, false, 0, "mention");
  expect(p.next_at).toBe(MAX_GAP_MS.mention);
  expect(nextPace(p, true, 0, "mention")).toEqual({ quiet: 0, next_at: 0 });
});

it("starts no sync model into a usage limit, and paces each phase by itself", () => {
  const root = mkdtempSync(join(tmpdir(), "pace-")), now = Date.now();
  expect(syncHold(root, "claude", "main", now)).toBeNull();
  writePace(root, "mention", { quiet: 1, next_at: now + 60_000 });
  expect(syncHold(root, "claude", "mention", now)?.reason).toBe("quiet");
  expect(syncHold(root, "claude", "main", now)).toBeNull();
  expect(pauseProvider(root, "claude", now + 3_600_000, "provider_rate_limit")).toBe(true);
  expect(pauseProvider(root, "claude", now + 1000, "provider_rate_limit")).toBe(false);
  expect(syncHold(root, "claude", "main", now)?.reason).toBe("provider_pause");
  expect(syncHold(root, "codex", "main", now)).toBeNull();
});

it("refuses to start a sync from inside a sync run", () => {
  const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "../tasks.ts"), "sync"], { env: { ...process.env, TASK_SYNC_PHASE: "main" } });
  expect(r.exitCode).not.toBe(0);
  expect(r.stderr.toString()).toContain("tasks.ts upsert");
});

it("moves a source's cursor only when the log shows its server answered", () => {
  const sources = [{ source: "github", mcp: "gh" }, { source: "jira", mcp: "atlassian" }, { source: "slack", mcp: "slack" }];
  const claims = { collected: ["github", "jira", "slack"], "recent-covered-until": ["jira=2026-01-02T00:00:00Z", "slack=2026-01-02T00:00:00Z"] };
  const codex = JSON.stringify({ type: "item.completed", item: { type: "mcp_tool_call", server: "x-slack", status: "completed", error: null, result: {} } });
  const failed = codex.replace("x-slack", "x-atlassian").replace('"completed","error":null', '"failed","error":{}');
  expect(backedClaims(claims, sources, `${codex}\n${failed}`)).toEqual({ args: ["--collected", "github", "--collected", "slack", "--recent-covered-until", "slack=2026-01-02T00:00:00Z"], missed: ["jira"] });
  const claude = [{ message: { content: [{ type: "tool_use", id: "1", name: "mcp__plugin_Atlassian__search" }] } }, { message: { content: [{ type: "tool_result", tool_use_id: "1" }] } }].map((l) => JSON.stringify(l)).join("\n");
  expect(backedClaims(claims, sources, claude).missed).toEqual(["slack"]);
});

it("prefers a phase's own runner, then sync, then batch", () => {
  const cfg = { worker_commands: { batch: ["b"], sync: ["s"], sync_mention: ["m"] } };
  expect([syncCommand(cfg, "mention"), syncCommand(cfg, "main"), syncCommand({ worker_commands: { batch: ["b"] } }, "main")]).toEqual([["m"], ["s"], ["b"]]);
});

it("lets a mention run move only the recent cursor", () => {
  const log = JSON.stringify({ type: "item.completed", item: { type: "mcp_tool_call", server: "slack", status: "completed" } });
  const claims = { collected: ["slack"], ended: ["jira=[]"], "recent-covered-until": ["slack=2026-01-02T00:00:00Z"], "covered-until": ["slack=2026-01-02T00:00:00Z"] };
  const args = (phase: "main" | "mention") => backedClaims(claims, [{ source: "slack", mcp: "slack" }], log, phase).args;
  expect(args("mention")).toEqual(["--collected", "slack", "--recent-covered-until", "slack=2026-01-02T00:00:00Z"]);
  expect(args("main")).toContain("--covered-until");
});

it("keeps what a sync run claims from moving the watermark by itself", () => {
  const path = join(mkdtempSync(join(tmpdir(), "claims-")), "tasks");
  const upsert = (phase: Record<string, string>) => Bun.spawnSync([process.execPath, join(import.meta.dir, "../tasks.ts"), "upsert", "--collected", "jira", "--recent-covered-until", "jira=2026-01-02T00:00:00Z"],
    { stdin: Buffer.from(""), env: { ...process.env, TASK_LEDGER: path, ...phase } }).stdout.toString();
  expect(upsert({ TASK_SYNC_PHASE: "mention" })).not.toContain("recent-covered-until");
  expect(upsert({})).toContain("jira-recent-covered-until");
});
