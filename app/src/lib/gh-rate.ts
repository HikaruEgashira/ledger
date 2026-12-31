// Hourly record of the GitHub API limits: the lowest remaining quota seen, and the calls GitHub refused for the limit.
// One row per UTC hour in `gh_rate_hourly`; docs/gh-budget.md has the queries.
import type { Database } from "bun:sqlite";
import { storeDb } from "./store.ts";

const hourOf = (at: number) => new Date(at).toISOString().slice(0, 13);

/** A failing metric must never fail the call it measures. */
function quietly(f: () => void): void {
  try {
    f();
  } catch (e) {
    console.error(`error: gh rate metric: ${(e as Error).message}`);
  }
}

/** Lower the hour's minimum to this /rate_limit reading. */
export function recordRemaining(core: number, graphql: number, at = Date.now(), db?: Database): void {
  quietly(() => (db ?? storeDb()).query(
    `INSERT INTO gh_rate_hourly (hour, core_min, graphql_min) VALUES (?, ?, ?)
     ON CONFLICT (hour) DO UPDATE SET core_min = min(ifnull(core_min, excluded.core_min), excluded.core_min),
       graphql_min = min(ifnull(graphql_min, excluded.graphql_min), excluded.graphql_min)`,
  ).run(hourOf(at), core, graphql));
}

export type Hits = { http_403: number; http_429: number; other: number };

/** Refusals in gh's own error lines. Only a line that starts as gh prints it counts: source code and logs a worker reads
 * quote the same words. GraphQL reports its limit without an HTTP status, so those land in `other`. */
export function limitHits(text: string): Hits {
  const hits: Hits = { http_403: 0, http_429: 0, other: 0 };
  for (const line of text.split(/\r?\n/)) {
    if (!/^(?:gh: |GraphQL: |HTTP 4\d\d\b)/.test(line)) continue;
    const status = /^HTTP (4\d\d)\b|\(HTTP (4\d\d)\)/.exec(line);
    const code = status?.[1] ?? status?.[2];
    if (code === "429") hits.http_429++;
    else if (/API rate limit (?:already )?exceeded|secondary rate limit/i.test(line)) hits[code === "403" ? "http_403" : "other"]++;
  }
  return hits;
}

/** Count the refusals `text` reports, in the hour of `at`. */
export function recordLimitHits(text: string, at = Date.now(), db?: Database): void {
  const h = limitHits(text);
  if (!(h.http_403 + h.http_429 + h.other)) return;
  quietly(() => (db ?? storeDb()).query(
    `INSERT INTO gh_rate_hourly (hour, http_403, http_429, other) VALUES (?, ?, ?, ?)
     ON CONFLICT (hour) DO UPDATE SET http_403 = http_403 + excluded.http_403, http_429 = http_429 + excluded.http_429, other = other + excluded.other`,
  ).run(hourOf(at), h.http_403, h.http_429, h.other));
}
