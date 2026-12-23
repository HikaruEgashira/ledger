// GitHub API budget: the user's 5000/h REST and GraphQL limits are shared with every other session and tool on the
// same token, so workers start only while they fit in what is left. Reading /rate_limit costs nothing against it.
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

export function fetchLimits(now = Date.now(), gh: string = localConfig().gh_path ?? "gh"): Limits | null {
  if (cached?.gh === gh && now - cached.at < TTL_MS) return cached.limits;
  let limits: Limits | null = null;
  try {
    const r = exec([gh, "api", "rate_limit", "--jq", "{core: .resources.core, graphql: .resources.graphql}"], { timeoutMs: 20_000 });
    if (r.code === 0) {
      const data = JSON.parse(r.stdout);
      if ([data?.core, data?.graphql].every((b) => Number.isFinite(b?.remaining) && Number.isFinite(b?.limit) && Number.isFinite(b?.reset)))
        limits = { core: data.core, graphql: data.graphql };
    }
  } catch {}
  cached = { gh, at: now, limits };
  return limits;
}

export const LIMITS_UNKNOWN = "GitHub rate limit unavailable";
/** Unknown limits are not a passing preflight; retry when the next probe can read them. */
export function githubBudget(running: number, now = Date.now(), cfg: Record<string, any> = localConfig()): Budget {
  const l = fetchLimits(now, cfg.gh_path ?? "gh");
  if (!l) return { starts: 0, reason: LIMITS_UNKNOWN };
  const reserve = Number.isInteger(cfg.github_reserve) && cfg.github_reserve >= 0 ? cfg.github_reserve : DEFAULT_RESERVE;
  return budget(l, reserve, PER_WORKER, running);
}
