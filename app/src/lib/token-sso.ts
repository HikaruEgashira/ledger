// Periodic probe of the ghtkn apps' SAML SSO grant: a revoked grant pauses worker starts until it is re-authorized.
import { join } from "node:path";
import { writeApp } from "./org.ts";
import type { RunnerChecks } from "./worker.ts";
import * as store from "./store.ts";

export const SSO_REVOKED_RE = /Resource protected by organization SAML enforcement|token's access was revoked|X-GitHub-SSO: required/i;
export const SSO_PAUSE_REASON = "token_sso_revoked";
/** A probe every 5 min renews a 10 min pause, so starts stay held while revoked and resume within 10 min of re-authorization. */
export const SSO_CHECK_MS = 5 * 60_000;
export const SSO_PAUSE_MS = 10 * 60_000;
// Only ghtkn's own error text: a broad match tripped on commands and prose echoed into the shared worker log.
export const WORKER_AUTH_UNAVAILABLE_RE = /ghtkn agent is locked/i;

/** ghtkn apps to probe: config sso_check_apps, else the read app and the write app (default <org>/write). */
export function ssoApps(cfg: Record<string, any>, org: string): string[] {
  if (Array.isArray(cfg.sso_check_apps)) return cfg.sso_check_apps.filter((a: unknown): a is string => typeof a === "string" && !!a);
  return [...new Set([cfg.ghtkn_read_app, writeApp(cfg, org)].filter((a): a is string => typeof a === "string" && !!a))];
}

export type Exec = (cmd: string[], env: Record<string, string | undefined>) => Promise<{ code: number; out: string }>;

export interface AppProbe { revoked: string[]; unavailable: string[] }

/** Require each configured app to answer the org probe; SAML refusals and all other failures hold workers. */
export async function probeApps(apps: string[], org: string, exec: Exec, gh = "gh"): Promise<AppProbe> {
  const result: AppProbe = { revoked: [], unavailable: [] };
  if (!apps.length) return { ...result, unavailable: ["no ghtkn apps configured"] };
  for (const app of apps) {
    const r = await exec([gh, "api", "-i", `orgs/${org}/repos?per_page=1`], { ...process.env, GHTKN_APP: app });
    if (SSO_REVOKED_RE.test(r.out)) result.revoked.push(app);
    else if (r.code !== 0 || !/^HTTP\/\d(?:\.\d)?\s+200\b/m.test(r.out)) result.unavailable.push(app);
  }
  return result;
}

/** Compatibility helper for callers that only need the SAML subset. */
export async function revokedApps(apps: string[], org: string, exec: Exec): Promise<string[]> {
  return (await probeApps(apps, org, exec)).revoked;
}

export interface WorkerReadiness { ready: boolean; checked_at: string; blockers: string[]; runners?: RunnerChecks }
export const workerReadinessPath = (root: string) => join(root, "worker_readiness");

export function readWorkerReadiness(root: string): WorkerReadiness {
  return store.doc(workerReadinessPath(root), { ready: false, checked_at: "", blockers: ["preflight pending"] });
}

export function writeWorkerReadiness(root: string, blockers: string[], now = Date.now(), runners?: RunnerChecks): { previous: WorkerReadiness; current: WorkerReadiness } {
  const previous = readWorkerReadiness(root);
  const current = { ready: blockers.length === 0, checked_at: new Date(now).toISOString(), blockers: [...new Set(blockers)], runners: runners ?? previous.runners };
  store.setDoc(workerReadinessPath(root), current);
  return { previous, current };
}

export function blockWorkerReadiness(root: string, blocker: string, now = Date.now()): void {
  const current = readWorkerReadiness(root);
  writeWorkerReadiness(root, [...current.blockers.filter((x) => x !== "preflight pending"), blocker], now);
}

/** Update auth pauses without replacing a live provider or GitHub rate-limit pause. */
export function applySso(path: string, revoked: string[], now: number): "paused" | "resumed" | null {
  const cur = store.doc<{ until?: string; reason?: string }>(path, {});
  const mine = cur.reason?.startsWith(SSO_PAUSE_REASON) ?? false;
  if (revoked.length) {
    const until = now + SSO_PAUSE_MS;
    if (!mine && cur.reason !== "write_token_saml_revoked" && Date.parse(cur.until ?? "") > now) return null;
    store.setDoc(path, { until: new Date(until).toISOString(), at: new Date(now).toISOString(), reason: `${SSO_PAUSE_REASON}:${revoked.join(",")}` });
    return mine ? null : "paused";
  }
  if (!mine && cur.reason !== "write_token_saml_revoked") return null;
  store.setDoc(path, {});
  return "resumed";
}

export const pausePath = (root: string) => join(root, "poller_rate_limit");
