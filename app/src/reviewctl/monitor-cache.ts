// Monitor follows the adaptive polling interval. Most rows have not changed since
// the last tick, so one batched GraphQL probe reads a cheap fingerprint for every cached row, and the full view
// runs only for rows whose fingerprint moved (or that have no cached view yet). syncRows still sees a full live
// payload for every row, so its behavior is unchanged.
import * as store from "../lib/store.ts";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Obj } from "../lib/util.ts";
import { parsePrUrl, POST_MERGE_STATUSES, runGh } from "./core.ts";

/** A merged PR cannot reopen. Delivery follows releases independently, using the
 * recorded merge commit. Keep probing incomplete or inconsistent merge records. */
export const needsMonitor = (row: Obj): boolean =>
  !(POST_MERGE_STATUSES.has(row.status) && row.live?.state === "MERGED" &&
    row.delivery?.merge?.commit_sha && row.delivery.merge.commit_sha === row.live.mergeCommit?.oid);

/** A cached view is refetched after this long even when its fingerprint holds (safety net for fields it misses). */
export const MAX_AGE_MS = 15 * 60_000;
/** Age refreshes per tick, oldest first; unbounded refreshes made a tick outlast MAX_AGE and re-view every row each tick. */
export const AGE_REFRESHES_PER_TICK = 40;
/** Aliases per probe request; GitHub caps node count per query, and one request per tick is the goal. */
export const CHUNK = 25;
const MIN_SPLIT = 6;

export type Entry = { fp: string | null; at: number; live: Obj };
export type Cache = Record<string, Entry>;
export type Probe = (urls: string[]) => Record<string, string>;
export type Viewer = (url: string) => Obj;

const PROBE_FIELDS =
  "updatedAt headRefOid baseRefOid mergeable mergeStateStatus reviewDecision state isDraft " +
  "commits(last:1){nodes{commit{statusCheckRollup{state contexts{totalCount " +
  "checkRunCountsByState{state count} statusContextCountsByState{state count}}}}}}";

export function probeQuery(urls: string[]): string {
  const byRepo = new Map<string, [number, number][]>();
  urls.forEach((url, i) => {
    const [repo, n] = parsePrUrl(url);
    byRepo.set(repo, [...(byRepo.get(repo) ?? []), [i, n]]);
  });
  const parts = [...byRepo].map(([repo, prs], r) => {
    const [owner, name] = repo.split("/");
    const pulls = prs.map(([i, n]) => `p${i}:pullRequest(number:${n}){${PROBE_FIELDS}}`).join(" ");
    return `r${r}:repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){${pulls}}`;
  });
  return `query{${parts.join(" ")}}`;
}

/** Fingerprints keyed by URL; a URL missing from the result (error, deleted PR) simply gets a full view. */
export function parseProbe(urls: string[], payload: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  const data = (payload as Obj)?.data;
  if (!data || typeof data !== "object") return out;
  for (const repo of Object.values(data as Obj)) {
    if (!repo || typeof repo !== "object") continue;
    for (const [alias, pr] of Object.entries(repo as Obj)) {
      const i = Number(alias.slice(1));
      if (!alias.startsWith("p") || !Number.isInteger(i) || !urls[i] || !pr) continue;
      out[urls[i]] = JSON.stringify(pr);
    }
  }
  return out;
}

export function ghProbe(urls: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  // GitHub answers an expensive probe with 502 HTML; halving the chunk keeps those rows off the full-view path.
  const run = (chunk: string[]): void => {
    const r = runGh(["api", "graphql", "-f", `query=${probeQuery(chunk)}`], { timeoutSec: 30 });
    // Partial errors (one PR deleted) still return data for the rest; gh exits non-zero but prints the JSON.
    let got: Record<string, string> | null = null;
    if (r !== "timeout")
      try {
        got = parseProbe(chunk, JSON.parse(r.stdout));
      } catch {}
    if (got) Object.assign(out, got);
    else if (chunk.length >= 2 * MIN_SPLIT) {
      run(chunk.slice(0, chunk.length >> 1));
      run(chunk.slice(chunk.length >> 1));
    }
  };
  for (let i = 0; i < urls.length; i += CHUNK) run(urls.slice(i, i + CHUNK));
  return out;
}

export function readCache(path: string): Cache {
  return store.map(path) as Cache;
}

export function writeCache(path: string, cache: Cache): void {
  store.setMap(path, cache);
}

/** A viewer that serves unchanged rows from `prior` and records every row it served into `next`. Candidates are probed
 * a chunk at a time as the rows are reached, uncached ones too, so a first view already stores its fingerprint. */
export function cachedViewer(prior: Cache, next: Cache, candidates: string[], view: Viewer, probe: Probe = ghProbe, now = Date.now()): Viewer {
  const fps: Record<string, string> = {};
  const chunkOf = new Map(candidates.map((u, i) => [u, Math.floor(i / CHUNK)]));
  const probed = new Set<number>();
  const aged = candidates.filter((u) => prior[u] && now - prior[u].at >= MAX_AGE_MS);
  const refresh = new Set(aged.sort((a, b) => prior[a].at - prior[b].at).slice(0, AGE_REFRESHES_PER_TICK));
  return (url) => {
    const chunk = chunkOf.get(url);
    if (chunk !== undefined && !probed.has(chunk)) {
      probed.add(chunk);
      try {
        Object.assign(fps, probe(candidates.slice(chunk * CHUNK, (chunk + 1) * CHUNK)));
      } catch {}
    }
    const fp = fps[url] ?? null;
    const hit = prior[url];
    if (hit && fp !== null && hit.fp === fp && !refresh.has(url)) {
      next[url] = hit;
      return structuredClone(hit.live);
    }
    const live = view(url);
    next[url] = { fp, at: now, live: structuredClone(live) };
    return live;
  };
}
