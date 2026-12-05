import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { storeDb } from "./lib/store.ts";

const DAY = 86400000;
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
