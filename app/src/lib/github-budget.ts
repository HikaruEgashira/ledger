// GitHub API budget: the user's 5000/h REST and GraphQL limits are shared with every other session and tool on the
// same token, so workers start only while they fit in what is left. Reading /rate_limit costs nothing against it.
import { recordRemaining } from "./gh-rate.ts";
import { localConfig } from "./org.ts";
import { exec } from "./util.ts";

/** REST calls one review worker spends (gh pr view/diff/checks, run logs, repo metadata), measured from worker.log. */
export const PER_WORKER = 60;
/** Left untouched for other sessions and tools on the same token. */
export const DEFAULT_RESERVE = 1000;
const TTL_MS = 60_000;

type Bucket = { remaining: number; limit: number; reset: number };
export type Limits = { core: Bucket; graphql: Bucket };
export type Budget = { starts: number; reason?: string; until?: number };

/** How many more workers may start: (remaining - reserve - what running workers will still spend) / PER_WORKER,
 * in the tighter of REST and GraphQL. remaining lags the workers started since the last reading, so they count too. */
export function budget(l: Limits, reserve = DEFAULT_RESERVE, perWorker = PER_WORKER, running = 0): Budget {
  let starts = Infinity, reason: string | undefined, until: number | undefined;
  for (const [name, b] of Object.entries(l) as [string, Bucket][]) {
    const n = Math.max(0, Math.floor((b.remaining - reserve - running * perWorker) / perWorker));
    if (n < starts) {
      starts = n;
      reason = `${name} ${b.remaining}/${b.limit} (reserve ${reserve})`;
      until = b.reset * 1000;
    }
  }
  return starts > 0 ? { starts } : { starts: 0, reason, until };
}

let cached: { gh: string; at: number; limits: Limits | null } | null = null;

const TIMEOUT_MS = 20_000;
const command = (gh: string) => [gh, "api", "rate_limit", "--jq", "{core: .resources.core, graphql: .resources.graphql}"];
const fresh = (gh: string, now: number) => cached?.gh === gh && now - cached.at < TTL_MS;

function parse(code: number, stdout: string): Limits | null {
  if (code !== 0) return null;
  const data = JSON.parse(stdout);
  return [data?.core, data?.graphql].every((b) => Number.isFinite(b?.remaining) && Number.isFinite(b?.limit) && Number.isFinite(b?.reset))
    ? { core: data.core, graphql: data.graphql } : null;
}

/** Keeps a reading for the TTL and in the hourly record; an unreadable limit is cached but not recorded. */
function remember(gh: string, at: number, limits: Limits | null): void {
  cached = { gh, at, limits };
  if (limits) recordRemaining(limits.core.remaining, limits.graphql.remaining, at);
}

export function fetchLimits(now = Date.now(), gh: string = localConfig().gh_path ?? "gh"): Limits | null {
  if (fresh(gh, now)) return cached!.limits;
  let limits: Limits | null = null;
  try {
    const r = exec(command(gh), { timeoutMs: TIMEOUT_MS });
    limits = parse(r.code, r.stdout);
  } catch {}
  remember(gh, now, limits);
  return limits;
}

let probe: { kill(): void } | null = null;
/** The timeout below lives in this process, so a probe left behind by an exit would run unbounded. */
export const stopProbe = () => probe?.kill();

/** Fills the cache without blocking the event loop; serve awaits it before each synchronous githubBudget. */
export async function refreshLimits(gh: string = localConfig().gh_path ?? "gh"): Promise<void> {
  if (fresh(gh, Date.now())) return;
  let limits: Limits | null = null;
  try {
    const p = Bun.spawn(command(gh), { stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: TIMEOUT_MS });
    probe = p;
    const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
    limits = parse(code, out);
  } catch {}
  probe = null;
  remember(gh, Date.now(), limits);
}

export const LIMITS_UNKNOWN = "GitHub rate limit unavailable";
/** Unknown limits are not a passing preflight; retry when the next probe can read them. */
export function githubBudget(running: number, now = Date.now(), cfg: Record<string, any> = localConfig()): Budget {
  const l = fetchLimits(now, cfg.gh_path ?? "gh");
  if (!l) return { starts: 0, reason: LIMITS_UNKNOWN };
  const reserve = Number.isInteger(cfg.github_reserve) && cfg.github_reserve >= 0 ? cfg.github_reserve : DEFAULT_RESERVE;
  return budget(l, reserve, PER_WORKER, running);
}
