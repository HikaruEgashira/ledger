// Periodic probe of the ghtkn apps' SAML SSO grant: a revoked grant pauses worker starts until it is re-authorized.
import { join } from "node:path";
import { writeApp } from "./org.ts";
import type { RunnerChecks } from "./worker.ts";
import * as store from "./store.ts";

export const SSO_REVOKED_RE = /Resource protected by organization SAML enforcement|token's access was revoked|X-GitHub-SSO: required/i;
export const SSO_PAUSE_REASON = "token_sso_revoked";
/** A probe every 5 min renews a 10 min pause, so starts stay held while revoked and resume within 10 min of re-authorization. */
export const SSO_CHECK_MS = 5 * 60_000;
/** A dropped connection says nothing about the grant: probe again after the github-budget cache (60 s) expires. */
export const SSO_RETRY_MS = 60_000;
export const SSO_PAUSE_MS = 10 * 60_000;
// Only ghtkn's own error text: a broad match tripped on commands and prose echoed into the shared worker log.
export const WORKER_AUTH_UNAVAILABLE_RE = /ghtkn agent is locked/i;

/** ghtkn apps to probe: config sso_check_apps, else the read app and the write app (default <org>/write). */
export function ssoApps(cfg: Record<string, any>, org: string): string[] {
  if (Array.isArray(cfg.sso_check_apps)) return cfg.sso_check_apps.filter((a: unknown): a is string => typeof a === "string" && !!a);
  return [...new Set([cfg.ghtkn_read_app, writeApp(cfg, org)].filter((a): a is string => typeof a === "string" && !!a))];
}

// Go's TCP/TLS/HTTP2 failures as gh prints them; "dial unix" (the ghtkn agent) is a local fault and stays out.
const NETWORK_RE = /error connecting to |TLS handshake timeout|dial tcp|i\/o timeout|connection reset by peer|server sent GOAWAY/i;
/** Exit code of a probe killed by SIGTERM at its time limit. */
const TIMED_OUT = 143;

export type Exec = (cmd: string[], env: Record<string, string | undefined>) => Promise<{ code: number; out: string }>;

/** unreachable: the unavailable apps whose probe lost the network, not the credentials. */
export interface AppProbe { revoked: string[]; unavailable: string[]; unreachable: string[] }

/** Require each configured app to answer the org probe; SAML refusals and all other failures hold workers. */
export async function probeApps(apps: string[], org: string, exec: Exec, gh = "gh"): Promise<AppProbe> {
  const result: AppProbe = { revoked: [], unavailable: [], unreachable: [] };
  if (!apps.length) return { ...result, unavailable: ["no ghtkn apps configured"] };
  for (const app of apps) {
    const r = await exec([gh, "api", "-i", `orgs/${org}/repos?per_page=1`], { ...process.env, GHTKN_APP: app });
    if (SSO_REVOKED_RE.test(r.out)) result.revoked.push(app);
    else if (r.code !== 0 || !/^HTTP\/\d(?:\.\d)?\s+200\b/m.test(r.out)) {
      result.unavailable.push(app);
      if (r.code === TIMED_OUT || NETWORK_RE.test(r.out)) result.unreachable.push(app);
    }
  }
  return result;
}

/** Wait before the next probe: short only when the network is the sole reason workers are held. */
export function nextProbeMs(probe: AppProbe, limitsUnknown: boolean): number {
  if (probe.revoked.length || probe.unavailable.length !== probe.unreachable.length) return SSO_CHECK_MS;
  return probe.unreachable.length || limitsUnknown ? SSO_RETRY_MS : SSO_CHECK_MS;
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
