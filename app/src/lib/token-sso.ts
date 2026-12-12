// Periodic probe of the ghtkn apps' SAML SSO grant: a revoked grant pauses worker starts until it is re-authorized.
import { join } from "node:path";
import * as store from "./store.ts";

export const SSO_REVOKED_RE = /Resource protected by organization SAML enforcement|token's access was revoked|X-GitHub-SSO: required/i;
export const SSO_PAUSE_REASON = "token_sso_revoked";
/** A probe every 5 min renews a 10 min pause, so starts stay held while revoked and resume within 10 min of re-authorization. */
export const SSO_CHECK_MS = 5 * 60_000;
export const SSO_PAUSE_MS = 10 * 60_000;

/** ghtkn apps to probe: config sso_check_apps, else the read app and the write app (default <org>/write). */
export function ssoApps(cfg: Record<string, any>, org: string): string[] {
  if (Array.isArray(cfg.sso_check_apps)) return cfg.sso_check_apps.filter((a: unknown): a is string => typeof a === "string" && !!a);
  return [...new Set([cfg.ghtkn_read_app, cfg.ghtkn_write_app ?? `${org}/write`].filter((a): a is string => typeof a === "string" && !!a))];
}

export type Exec = (cmd: string[], env: Record<string, string | undefined>) => Promise<{ code: number; out: string }>;

/** Apps whose token answers the org with a SAML refusal. Other failures (network, locked credential store) are not a revocation. */
export async function revokedApps(apps: string[], org: string, exec: Exec): Promise<string[]> {
  const out: string[] = [];
  for (const app of apps) {
    const r = await exec(["gh", "api", "-i", `orgs/${org}/repos?per_page=1`], { ...process.env, GHTKN_APP: app });
    if (SSO_REVOKED_RE.test(r.out)) out.push(app);
  }
  return out;
}

/** Write or clear the queue pause (rate-limit.json) for the probe result; never shortens or clears another reason's pause. */
export function applySso(path: string, revoked: string[], now: number): "paused" | "resumed" | null {
  const cur = store.readJson<{ until?: string; reason?: string }>(path, {});
  const mine = cur.reason?.startsWith(SSO_PAUSE_REASON) ?? false;
  if (revoked.length) {
    const until = now + SSO_PAUSE_MS;
    if (!mine && Date.parse(cur.until ?? "") > until) return null;
    store.writeJson(path, { until: new Date(until).toISOString(), at: new Date(now).toISOString(), reason: `${SSO_PAUSE_REASON}:${revoked.join(",")}` }, 2);
    return mine ? null : "paused";
  }
  if (!mine) return null;
  store.writeJson(path, {}, 2);
  return "resumed";
}

export const pausePath = (root: string) => join(root, "logs/review-poller/rate-limit.json");
