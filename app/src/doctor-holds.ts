#!/usr/bin/env bun
// Items the app holds on purpose, keyed by URL, using the app's own predicates so the doctor scan cannot drift from them.
import { join, resolve } from "node:path";
import { readLedger } from "./ledger.ts";
import { isDispatched, isParked, readAuthored, readDispatched, readParked } from "./authored-prs.ts";
import { reviewIntent } from "../../packages/core/src/review-request.ts";
import { requestedExcluded } from "../../packages/core/src/review-target.ts";
import { scopeExcluder, targets } from "./queue.ts";

const ROOT = resolve(import.meta.dir, "../..");

export function holds(root = ROOT): Record<string, string> {
  const out: Record<string, string> = {};
  const rows = readLedger(join(root, "pull_requests"));
  const excluded = scopeExcluder();
  const queued = new Set(targets(rows).map((t) => t.url));
  for (const r of rows) {
    if (r.status === "recovering") continue;
    const { requested, scope } = reviewIntent(r);
    if (r.live?.isDraft) out[r.url] = "draft";
    else if (requestedExcluded(requested, excluded(r.url, scope, r.live?.updatedAt))) out[r.url] = "scope_excluded";
    else if (r.status === "queued" && !queued.has(r.url)) out[r.url] = "approved_at_head";
  }
  const parked = readParked();
  const dispatched = readDispatched();
  for (const r of readAuthored()) {
    if (r.status === "mine_ready_to_merge") out[r.url] = "merge_loop";
    else if (r.reason === "draft") out[r.url] = "draft";
    else if (isParked(r, parked)) out[r.url] = "parked";
    else if (isDispatched(r, dispatched)) out[r.url] = "dispatched_to_human";
  }
  return out;
}

if (import.meta.main) console.log(JSON.stringify(holds()));
