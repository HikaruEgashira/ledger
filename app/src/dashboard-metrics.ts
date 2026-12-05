import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { Event } from "./security-escalations.ts";
import { storeDb } from "./lib/store.ts";

const DAY = 86400000;
export function issueDays(events: Event[], now = Date.now()) {
  const day = (time: number) => Math.floor((time + 9 * 3600000) / DAY) * DAY - 9 * 3600000;
  const relevant = events.filter(e => ["opened", "closed", "reopened"].includes(e.event))
    .sort((a,b) => Date.parse(a.at) - Date.parse(b.at));
  if (!relevant.length) return [];
  const start = Math.max(day(now) - 29 * DAY, day(Date.parse(relevant[0].at)));
  const days = Array.from({length: 1 + Math.floor((day(now) - start) / DAY)}, (_, i) => ({
    time: start + i * DAY, incoming: 0, closed: 0, first: [] as number[],
  }));
  const opened = new Map<string, number>(), closed = new Set<string>();
  for (const e of relevant) {
    const at = Date.parse(e.at);
    const row = days[(day(at) - start) / DAY];
    if (e.event === "opened") opened.set(e.url, at);
    if (e.event === "closed") {
      if (row) {
        row.closed++;
        if (opened.has(e.url) && !closed.has(e.url)) row.first.push((at - opened.get(e.url)!) / 3600000);
      }
      closed.add(e.url);
    } else if (row) row.incoming++;
  }
  return days.map(({time, incoming, closed, first}) => ({
    time, incoming, closed, p90: first.sort((a,b) => a-b)[Math.ceil(first.length * .9) - 1] ?? null,
  }));
}

type Window = {windowDurationMins?: number; usedPercent?: number};
type Limits = {accountId?: string; rateLimits?: {primary?: Window; secondary?: Window}};
function readLimits(): Promise<Limits | null> {
  return new Promise(resolve => {
    const proc = spawn("codex", ["app-server"], {stdio: ["pipe","pipe","ignore"]});
    const timer = setTimeout(() => finish(null), 10000);
    function finish(result: Limits | null) {
      clearTimeout(timer);
      proc.kill();
      resolve(result);
    }
    proc.on("error", () => finish(null));
    proc.on("exit", () => finish(null));
    proc.stdin.on("error", () => finish(null));
    function send(id: number, method: string, params: object) {
      proc.stdin.write(JSON.stringify({id, method, params}) + "\n");
    }
    createInterface({input: proc.stdout}).on("line", line => {
      try {
        const msg = JSON.parse(line);
        if (msg.id === 1 && msg.result) send(2, "account/rateLimits/read", {});
        if (msg.id === 2) finish(msg.result ?? null);
      } catch { finish(null); }
    });
    send(1, "initialize", {clientInfo: {name: "ledger", version: "1"}});
  });
}
let quotaRequest: Promise<void> | undefined, checked = 0, account: string | undefined;
export async function quotaHistory() {
  const db = storeDb();
  db.exec("CREATE TABLE IF NOT EXISTS dashboard_quota (account TEXT, time INTEGER, weekly REAL, short REAL, PRIMARY KEY(account,time))");
  if (!quotaRequest && Date.now() - checked > 15 * 60000) {
    checked = Date.now();
    quotaRequest = readLimits().then(limits => {
      account = limits?.accountId ? createHash("sha256").update(limits.accountId).digest("hex") : undefined;
      if (!account) return;
      const windows = [limits?.rateLimits?.primary, limits?.rateLimits?.secondary];
      const remaining = (minutes: number) => {
        const value = windows.find(w => w?.windowDurationMins === minutes)?.usedPercent;
        return typeof value === "number" && value >= 0 && value <= 100 ? 100 - value : null;
      };
      db.query("INSERT OR REPLACE INTO dashboard_quota VALUES(?,?,?,?)").run(account, checked, remaining(10080), remaining(300));
      db.query("DELETE FROM dashboard_quota WHERE time < ?").run(checked - 30 * DAY);
    }).finally(() => { quotaRequest = undefined; });
  }
  await quotaRequest;
  return account ? db.query("SELECT time, weekly, short FROM dashboard_quota WHERE account=? AND time>=? ORDER BY time").all(account, Date.now()-30*DAY) : [];
}
