// Worker health: the agent runner (config worker_command) owns its own credentials and login. ledger only watches its
// results: a streak of failed runs raises a dashboard banner until a run succeeds again. No provider-specific matching.
import * as store from "./lib/store.ts";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { parseLine } from "./lib/runner.ts";

/** Consecutive failed results before flagging; one failure can be a blip. */
export const FAIL_STREAK = 3;
const TAIL_BYTES = 2_000_000;

export interface WorkerHealth {
  /** First time the failure streak was seen; null while healthy. */
  failing_since: string | null;
  /** The runner's own error text of the newest failure. */
  reason?: string;
}

/** Finished turns of any runner, newest last; the digest identifies the line. */
export function results(log: string): { error: boolean; text: string; digest: string }[] {
  return log.split("\n").flatMap((line) => {
    const r = parseLine(line)?.result;
    return r ? [{ ...r, digest: createHash("sha256").update(line).digest("hex") }] : [];
  });
}

/** Next state: failing after FAIL_STREAK failures in a row, healthy once the newest result succeeds. */
export function judge(prev: WorkerHealth, rs: { error: boolean; text: string }[], now: string): WorkerHealth {
  const last = rs.at(-1);
  if (!last) return prev;
  if (!last.error) return { failing_since: null };
  const tail = rs.slice(-FAIL_STREAK);
  if (tail.length === FAIL_STREAK && tail.every((r) => r.error)) return { failing_since: prev.failing_since ?? now, reason: last.text };
  return prev;
}

function tail(path: string): string {
  if (!existsSync(path)) return "";
  const size = statSync(path).size;
  const start = Math.max(0, size - TAIL_BYTES);
  const buf = Buffer.alloc(size - start);
  const fd = openSync(path, "r");
  try {
    readSync(fd, buf, 0, buf.length, start);
  } finally {
    closeSync(fd);
  }
  return buf.toString("utf8");
}

export function readHealth(path: string): WorkerHealth {
  try {
    return store.doc<WorkerHealth>(path, { failing_since: null });
  } catch {
    return { failing_since: null };
  }
}

export function healthTick(root: string, now = new Date().toISOString()) {
  const path = join(root, "worker_health");
  const prev = readHealth(path);
  const observed = results(tail(join(root, "logs/review-poller/worker.log")));
  const state = judge(prev, observed, now);
  if (JSON.stringify(state) !== JSON.stringify(prev)) {
    store.setDoc(path, state);
  }
  const started = !prev.failing_since && !!state.failing_since;
  const cleared = !!prev.failing_since && !state.failing_since;
  const transition = started || cleared ? {
    event: started ? "WORKER_FAILING" : "WORKER_RECOVERED", at: now,
    since: state.failing_since ?? prev.failing_since, threshold: FAIL_STREAK,
    results: observed.slice(started ? -FAIL_STREAK : -1).map(({ digest, error }) => ({ sha256: digest, error })),
  } : null;
  return { state, started, transition };
}
