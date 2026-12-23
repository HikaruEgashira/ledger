#!/usr/bin/env bun
// Trusted exact-URL intake for the agent's review ledger.
import { type Program, runProgram } from "./lib/cli.ts";
import {
  type Micros,
  nowMicros,
  parseTime,
  type Obj,
  ReviewCtlError,
  timestamp,
  withLedgerLock,
} from "./lib/util.ts";
import {
  applyLive,
  applyRequestedLive,
  validateLive,
  DEFAULT_LEDGER,
  ghView,
  newRow,
  parsePrUrl,
  printJson,
  readLedger,
  writeLedger,
} from "./reviewctl/core.ts";
import { DIRECT, OWNED_REASON, POLLER_SOURCE, putReviewRequest } from "../../packages/core/src/review-request.ts";
import { reopenOnRequest } from "./task-reviews.ts";
import { PRE_MERGE, rejudge } from "../../packages/core/src/pr.ts";
import { localConfig } from "./lib/org.ts";
import { realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import * as store from "./lib/store.ts";
import type { RunRecord } from "./lib/run-budget.ts";
import { humanHold, readAuthored, readParked } from "./authored-prs.ts";

interface Args {
  ledger: string;
  urls: string[];
  priority: number;
  requested_at: string | null;
  reason: string;
  source: string | null;
  scope: string | null;
  execute: boolean;
}

export function canonicalUrls(values: string[]): string[] {
  const seen = new Set<string>();
  for (const value of values) {
    const [repository, number] = parsePrUrl(value);
    const url = `https://github.com/${repository}/pull/${number}`;
    if (!Number.isSafeInteger(number) || !/^[A-Za-z0-9.-]+\/[A-Za-z0-9_.-]+$/.test(repository))
      throw new ReviewCtlError(`invalid GitHub pull request URL: ${value}`);
    seen.add(url);
  }
  return [...seen];
}

export function validateReason(value: string): string {
  const reason = value.trim();
  if (!reason) throw new ReviewCtlError("exact-URL intake reason must not be empty");
  if (Buffer.byteLength(reason) > 4096)
    throw new ReviewCtlError("exact-URL intake reason is too large");
  return reason;
}

export function intakeRecord(
  url: string,
  priority: number,
  reason: string,
  live: Obj,
  now: Micros,
  source?: string | null,
  scope?: string | null,
  requestedAt = now,
): Obj {
  if (live.state !== "OPEN")
    throw new ReviewCtlError(`exact-URL intake requires an open PR: ${url}`);
  const row = newRow(url, priority, now);
  row.intake = {
    mode: "trusted-exact-url",
    reason,
    observed_at: timestamp(now),
    base_sha: live.baseRefOid,
    head_sha: live.headRefOid,
    pr_updated_at: live.updatedAt,
  };
  if (source === "user") {
    const request = { source, from: null, scope: DIRECT, strength: "required" as const, active: true, at: timestamp(requestedAt), reason };
    putReviewRequest(row, request);
  }
  if (source) row.intake.source = source;
  if (scope) row.intake.scope = scope;
  applyLive(row, live, { now });
  return row;
}

const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

/** Validate the live PR before starting a distinct review generation. */
export function requestAgain(row: Obj, reason: string, now: Micros, requestedAt: Micros | null, view = ghView): boolean {
  const dismissed = row.status === "dismissed";
  if (!dismissed && row.status !== "candidate" && row.status !== "closed" && !PRE_MERGE.has(row.status)) return false;
  const at = requestedAt ?? now;
  const previous = row.review_requests?.find((r: Obj) => r.source === "user" && r.from == null);
  if (previous?.at && at <= parseTime(previous.at)) return false;
  // With no message timestamp a repeated pending request has no distinct identity.
  if (!dismissed && requestedAt === null && previous?.active && previous.reason === reason) return false;
  const status = rejudge(reopenOnRequest(row.status), dismissed && !!row.relevance?.at && at > parseTime(row.relevance.at));
  if (status === "dismissed") return false;
  const live = view(row.url);
  validateLive(row, live);
  if (live.state !== "OPEN") return false;
  const request = { source: "user", from: null, scope: DIRECT, strength: "required" as const, active: true, at: timestamp(at), reason };
  putReviewRequest(row, request);
  applyRequestedLive(row, live, now);
  if (row.status === "queued" && status === "candidate") row.status = "candidate";
  return true;
}

/** An owned search hit is a hint. Only a live OPEN view can invalidate the closed generation. */
export function reopenOwned(row: Obj, scope: string, now: Micros, view = ghView): boolean {
  if (row.status !== "closed" || row.live?.state !== "CLOSED") return false;
  const live = view(row.url);
  validateLive(row, live);
  if (live.state !== "OPEN") return false;
  applyLive(row, live, { now });
  row.intake = { ...row.intake, source: POLLER_SOURCE, scope, observed_at: timestamp(now),
    base_sha: live.baseRefOid, head_sha: live.headRefOid, pr_updated_at: live.updatedAt };
  return true;
}

/** Legacy judge wrote by=agent even when run manually. Require a matching
 * worker session around the verdict; never infer intent from free-form prose. */
export function scopeDismissal(row: Obj, scope: string, runs: () => RunRecord[]): boolean {
  const r = row.relevance;
  if (row.status !== "dismissed" || row.intake?.source !== POLLER_SOURCE ||
      r?.verdict !== "dismissed" || r.by !== "agent") return false;
  // Owned all-PR scopes accept hits without a judge. Older automatic
  // dismissals predate the flag, so only a recorded all-PR verdict stands.
  if ("judge_scope" in r) return !!r.judge_scope && (r.judge_scope !== scope || r.judge_all !== true);
  const prior = /^PR in review scope (.+) detected by review poller$/.exec(row.intake.reason)?.[1] ?? row.intake.scope;
  if (!prior) return false;
  const at = Date.parse(r.at);
  const records = runs().filter(e => e.kind === "judge" && e.url === row.url);
  return records.some(start => start.event === "start" && start.session_id && Date.parse(start.at) <= at &&
    records.some(end => end.event === "exit" && end.session_id === start.session_id && Date.parse(end.at) >= at));
}

export function canRestoreScope(row: Obj, scope: string, root: string): boolean {
  if (!scopeDismissal(row, scope, () => store.rows(join(root, "runs")))) return false;
  const path = join(root, "authored_prs");
  const authored = readAuthored(path).find(r => r.url === row.url);
  return !authored || !humanHold(authored, readParked(path));
}

/** A newly configured owned scope may supersede an older poller scope at the same head. */
export function refreshOwnedScope(row: Obj, scope: string, opts?: { all: boolean; root: string; view?: typeof ghView }): boolean {
  if (row.status === "dismissed") {
    if (!opts?.all || !canRestoreScope(row, scope, opts.root)) return false;
    const live = (opts.view ?? ghView)(row.url);
    validateLive(row, live);
    if (live.state !== "OPEN") return false;
    const now = nowMicros();
    applyRequestedLive(row, live, now);
    row.intake = { ...row.intake, scope, observed_at: timestamp(now), base_sha: live.baseRefOid,
      head_sha: live.headRefOid, pr_updated_at: live.updatedAt };
    row.relevance = { verdict: "relevant", reason: `${OWNED_REASON} ${scope}`, by: "rule", at: timestamp(now) };
    return true;
  }
  if (!["candidate", "queued"].includes(row.status) || row.intake?.source !== POLLER_SOURCE || row.intake.scope === scope) return false;
  row.intake.scope = scope;
  return true;
}

function commandAdd(args: Args): void {
  if (args.source === "user" ? args.scope !== null : args.source !== POLLER_SOURCE || !args.scope?.trim())
    throw new ReviewCtlError("use --source user for an explicit user request or --source review-poller with --scope");
  if (!(args.priority >= 0 && args.priority <= 100))
    throw new ReviewCtlError("priority must be from 0 to 100");
  if (args.execute && real(args.ledger) !== real(DEFAULT_LEDGER))
    throw new ReviewCtlError("executed exact-URL intake requires the workspace ledger");
  const urls = canonicalUrls(args.urls);
  const reason = validateReason(args.reason);
  const now = nowMicros();
  const requestedAt = args.requested_at === null ? null : parseTime(args.requested_at);
  if (requestedAt !== null && (args.source !== "user" || requestedAt > now))
    throw new ReviewCtlError("--requested-at requires a user request at or before now");
  const owned = args.source === POLLER_SOURCE && localConfig().scopes?.find((s: Obj) => s.name === args.scope && s.owned);
  const results = withLedgerLock(args.ledger, () => {
    const rows = readLedger(args.ledger);
    const existing = new Map(rows.map((r) => [r.url, r]));
    let changed = false;
    const additions: Obj[] = [];
    const out: Obj[] = [];
    for (const url of urls) {
      const row = existing.get(url);
      if (row) {
        const action = row.status === "dismissed" ? "rejudge" : "requested";
        if (args.source === "user" && requestAgain(row, reason, now, requestedAt)) {
          changed = true;
          out.push({ action: args.execute ? action : `would_${action}`, url });
        } else if (owned && reopenOwned(row, args.scope!, now)) {
          changed = true;
          out.push({ action: args.execute ? "reopened" : "would_reopen", url });
        } else if (owned && refreshOwnedScope(row, args.scope!, { all: !!owned.all, root: dirname(args.ledger) })) {
          changed = true;
          out.push({ action: args.execute ? "rescoped" : "would_rescope", url });
        } else out.push({ action: "already_listed", url });
        continue;
      }
      const live = ghView(url);
      additions.push(intakeRecord(url, args.priority, reason, live, now, args.source, args.scope, requestedAt ?? now));
      out.push({
        action: args.execute ? "added" : "would_add",
        base_sha: live.baseRefOid,
        head_sha: live.headRefOid,
        priority: args.priority,
        url,
      });
    }
    if (args.execute && (changed || additions.length)) writeLedger(args.ledger, [...rows, ...additions]);
    return out;
  });
  for (const result of results) printJson(result);
}

const PROGRAM: Program<Args> = {
  prog: "intakectl",
  globals: { ledger: { kind: "path", default: DEFAULT_LEDGER } },
  commands: {
    validate: {
      run: (args) => {
        const rows = readLedger(args.ledger);
        printJson({ ledger: args.ledger, records: rows.length, valid: true });
      },
    },
    add: {
      positionals: [{ name: "urls", nargs: "+" }],
      options: {
        priority: { kind: "int", default: 50 },
        reason: { kind: "string", required: true },
        source: { kind: "string" },
        "requested-at": { kind: "string" },
        scope: { kind: "string" },
        execute: { kind: "flag" },
      },
      run: commandAdd,
    },
  },
};

export const main = (argv: string[]): number => runProgram(PROGRAM, argv, [ReviewCtlError]);

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
