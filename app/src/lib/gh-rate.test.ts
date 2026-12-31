import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ingestLogs, openDb } from "../db.ts";
import { SOURCES } from "../logs.ts";
import { limitHits, recordLimitHits, recordRemaining } from "./gh-rate.ts";
import { fetchLimits } from "./github-budget.ts";
import { storeDb } from "./store.ts";
import { exec } from "./util.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "gh-rate-"));
const REST = "gh: API rate limit exceeded for user ID 1. (HTTP 403)";
const all = (db = storeDb()) => db.query<any, []>("SELECT * FROM gh_rate_hourly ORDER BY hour").all();
const at = (iso: string) => Date.parse(iso);

test("keeps the lowest remaining quota of each hour", () => {
  const db = openDb(tmp());
  recordLimitHits(REST, at("2026-01-01T00:01:00Z"), db); // the hour's row can exist before its first reading
  recordRemaining(900, 4000, at("2026-01-01T00:10:00Z"), db);
  recordRemaining(120, 4500, at("2026-01-01T00:59:59Z"), db);
  recordRemaining(5000, 5000, at("2026-01-01T01:00:00Z"), db);
  expect(all(db)).toEqual([
    { hour: "2026-01-01T00", core_min: 120, graphql_min: 4000, http_403: 1, http_429: 0, other: 0 },
    { hour: "2026-01-01T01", core_min: 5000, graphql_min: 5000, http_403: 0, http_429: 0, other: 0 },
  ]);
});

test("counts gh's rate-limit refusals by status, and nothing that only mentions one", () => {
  expect(limitHits([REST, "HTTP 403: You have exceeded a secondary rate limit. (https://api.github.com/x)", "HTTP 429: Too Many Requests", "GraphQL: API rate limit already exceeded for user ID 1."].join("\n")))
    .toEqual({ http_403: 2, http_429: 1, other: 1 });
  expect(limitHits(["gh: Resource not accessible by integration (HTTP 403)", `  match: /API rate limit exceeded/`, `{"text":"${REST}"}`, "gh: Not Found (HTTP 404)"].join("\n")))
    .toEqual({ http_403: 0, http_429: 0, other: 0 });
});

test("a budget reading and a refused gh call reach the store", () => {
  const gh = join(tmp(), "gh");
  const b = (remaining: number) => ({ remaining, limit: 5000, reset: 1 });
  writeFileSync(gh, `#!/bin/sh\necho '${JSON.stringify({ core: b(42), graphql: b(43) })}'\n`, { mode: 0o755 });
  fetchLimits(at("2020-01-01T00:00:00Z"), gh);
  expect(all().find((r) => r.hour === "2020-01-01T00")).toMatchObject({ core_min: 42, graphql_min: 43 });
  const total = () => all().reduce((n, r) => n + r.http_403, 0);
  const before = total();
  writeFileSync(gh, `#!/bin/sh\necho '${REST}' >&2\nexit 1\n`);
  expect(exec([gh, "api", "user"]).code).toBe(1);
  expect(total()).toBe(before + 1);
});

test("counts refusals in the output of commands workers ran, once per log line", () => {
  const root = tmp(), log = join(root, SOURCES.worker!);
  mkdirSync(dirname(log), { recursive: true });
  const claude = (content: unknown) => ({ type: "user", session_id: "s", timestamp: "2026-01-01T05:00:00Z", message: { content: [{ type: "tool_result", is_error: true, content }] } });
  writeFileSync(log, [
    claude(`Exit code 1\n${REST}`),
    claude([{ type: "text", text: "HTTP 429: Too Many Requests" }]),
    { type: "item.completed", item: { type: "command_execution", aggregated_output: `${REST}\n` } },
    { type: "assistant", session_id: "s", message: { content: [{ type: "text", text: REST }] } },
  ].map((x) => JSON.stringify(x)).join("\n") + "\n");
  const db = openDb(root);
  ingestLogs(db, root, "2026-01-01T06:00:00Z");
  ingestLogs(db, root, "2026-01-01T06:01:00Z");
  expect(all(db)).toMatchObject([{ hour: "2026-01-01T05", http_403: 1, http_429: 1 }, { hour: "2026-01-01T06", http_403: 1, http_429: 0 }]);
});
