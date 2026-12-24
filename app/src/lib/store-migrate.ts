// One-time move of the legacy text store (the `files`/`records` tables and on-disk JSON/JSONL files) into collection tables.
import type { Database } from "bun:sqlite";
import { existsSync, readFileSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";

type Shape = "rows" | "log" | "map" | "doc" | "text";
/** Legacy name (relative to the store's directory) -> collection and how its body is shaped. */
export const LEGACY: Record<string, [string, Shape]> = {
  "pull_requests.jsonl": ["pull_requests", "rows"],
  "authored_prs.jsonl": ["authored_prs", "rows"],
  "tasks.jsonl": ["tasks", "rows"],
  "logs/security-escalations.jsonl": ["security_escalations", "log"],
  "logs/task-events.jsonl": ["task_events", "log"],
  "logs/task-decisions.jsonl": ["task_decisions", "log"],
  "logs/authored-decisions.jsonl": ["authored_decisions", "log"],
  "logs/wait-declared.jsonl": ["wait_declared", "log"],
  "logs/escalation.jsonl": ["escalations", "log"],
  "logs/runs.jsonl": ["runs", "log"],
  "logs/tiers/outcomes.jsonl": ["tier_outcomes", "log"],
  "logs/gh-budget.jsonl": ["gh_budget", "log"],
  "logs/shared-checkout.jsonl": ["shared_checkout", "log"],
  "logs/queue.json": ["queue", "map"],
  "logs/review-poller/heads.json": ["poller_heads", "map"],
  "logs/authored-auto-merge-failed.json": ["authored_auto_merge_failed", "map"],
  "logs/authored-ci-suppressed.json": ["authored_ci_suppressed", "map"],
  "logs/authored-ci-waived.json": ["authored_ci_waived", "map"],
  "logs/authored-decisions.json": ["authored_decision_state", "map"],
  "logs/authored-dispatched.json": ["authored_dispatched", "map"],
  "logs/authored-parked.json": ["authored_parked", "map"],
  "nudges.json": ["nudges", "map"],
  "logs/task-sync-keywords.json": ["task_sync_keywords", "doc"],
  "logs/task-sync-watermark.json": ["task_sync_watermark", "doc"],
  "logs/security-escalations-seen.json": ["security_escalations_seen", "doc"],
  "logs/review-poller/last_full_sweep.txt": ["poller_last_full_sweep", "text"],
  "logs/review-poller/last_poll.txt": ["poller_last_poll", "text"],
  "logs/review-poller/rate-limit.json": ["poller_rate_limit", "doc"],
  "logs/review-poller/worker-readiness.json": ["worker_readiness", "doc"],
  "logs/scheduler.json": ["scheduler", "doc"],
  "logs/auto-decide-state.json": ["auto_decide_state", "doc"],
  "logs/worker-health.json": ["worker_health", "doc"],
  "logs/decide-gh.json": ["decide_gh", "doc"],
  "logs/decide-gh-answered.json": ["decide_gh_answered", "doc"],
  "logs/monitor-view-cache.json": ["monitor_view_cache", "doc"],
  "logs/sync-outage.json": ["sync_outage", "doc"],
  "logs/tiers/learned.json": ["tier_learned", "doc"],
};

const lines = (body: string) => body.split(/\r?\n/).filter((l) => l.trim()).flatMap((l) => {
  try {
    return [JSON.parse(l)];
  } catch {
    return [];
  }
});

function parse(body: string, shape: Shape): unknown {
  if (shape === "text") return body.trim();
  if (shape === "rows" || shape === "log") return lines(body);
  try {
    return JSON.parse(body);
  } catch {
    return shape === "map" ? {} : null;
  }
}

function put(db: Database, ensure: (db: Database, name: string) => void, name: string, shape: Shape, v: unknown, mtime: number): void {
  if (shape === "doc" || shape === "text") {
    if (v === null) return;
    db.query("INSERT OR REPLACE INTO docs (name, data, mtime) VALUES (?, jsonb(?), ?)").run(name, JSON.stringify(v), mtime);
    return;
  }
  ensure(db, name);
  const entries: [string, unknown][] =
    shape === "map" ? Object.entries((v ?? {}) as object)
    : (v as any[]).map((r, i) => [shape === "rows" ? String(r?.url ?? r?.id ?? i) : String(i), r]);
  const ins = db.query(`INSERT OR REPLACE INTO ${name} (key, pos, data) VALUES (?, ?, jsonb(?))`);
  entries.forEach(([k, r], i) => ins.run(k, i, JSON.stringify(r)));
  db.query("INSERT OR REPLACE INTO collections (name, mtime) VALUES (?, ?)").run(name, mtime);
}

const known = (db: Database, name: string) =>
  !!db.query("SELECT 1 FROM collections WHERE name = ? UNION SELECT 1 FROM docs WHERE name = ?").get(name, name);

/** Idempotent: moves the legacy `files` table and on-disk legacy files into collections, then drops the legacy tables. */
export function migrate(db: Database, ensure: (db: Database, name: string) => void): void {
  const dir = db.filename && db.filename !== ":memory:" ? dirname(db.filename) : null;
  const legacy = () => !!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'files'").get();
  // A copy of the legacy store survives the move: VACUUM INTO cannot run inside the transaction.
  if (dir && legacy()) {
    const bak = `${db.filename}.bak-${new Date().toISOString().slice(0, 10)}`;
    if (!existsSync(bak))
      try {
        db.query("VACUUM INTO ?").run(bak);
      } catch {}
  }
  // Every process opens the store, so only a store with something to move takes the write lock.
  if (!legacy() && !(dir && Object.entries(LEGACY).some(([rel, [name]]) => existsSync(join(dir, rel)) && !known(db, name)))) return;
  db.transaction(() => {
    if (legacy()) {
      for (const f of db.query<{ name: string; body: string; mtime: number }, []>("SELECT name, body, mtime FROM files").all()) {
        const hit = LEGACY[f.name];
        if (hit && !known(db, hit[0])) put(db, ensure, hit[0], hit[1], parse(f.body, hit[1]), f.mtime);
      }
      db.exec("DROP TABLE IF EXISTS records; DROP TABLE files;");
    }
    if (!dir) return;
    for (const [rel, [name, shape]] of Object.entries(LEGACY)) {
      const path = join(dir, rel);
      if (!existsSync(path) || known(db, name)) continue;
      put(db, ensure, name, shape, parse(readFileSync(path, "utf8"), shape), Date.now());
      try {
        renameSync(path, `${path}.migrated`);
      } catch {}
    }
  }).immediate();
}
