// Approves GitHub environment deployment reviews (e.g. review-gate) on PRs this ledger approved.
// Such a gate lets PR code run with environment secrets, so only a run for the exact head this ledger verified
// is approved, only for pull_request runs, and only for environments listed in deployment_environments.
// Opt-in with deployment_environments = [...]; reviewctl-serve runs it with GHTKN_APP = deployment_app (a user token).
import { mergeView } from "../authored-prs.ts";
import { localConfig } from "../lib/org.ts";
import { exec } from "../lib/util.ts";
import { parsePrUrl, printJson, readLedger } from "./core.ts";
import { mergeCandidate, type View } from "./merge.ts";

type Obj = Record<string, any>;
export type Api = (args: string[], input?: string) => string;

const ghApi: Api = (args, input) => {
  const r = exec(["gh", "api", ...args, ...(input === undefined ? [] : ["--input", "-"])], { input, timeoutMs: 120_000 });
  if (r.code !== 0) throw new Error(`gh api ${args.at(-1)} failed${r.timedOut ? " (timeout)" : ""}: ${r.stderr.split("\n").filter((l) => !/WRN|agent-guard/.test(l)).join(" ").trim()}`);
  return r.stdout;
};

export function approveDeployments(row: Obj, live: Obj, environments: Set<string>, api: Api): Obj[] {
  const [repository] = parsePrUrl(row.url);
  const head: string = live.headRefOid;
  const runs: Obj[] = JSON.parse(api([`repos/${repository}/actions/runs?head_sha=${head}&status=waiting&event=pull_request&per_page=100`])).workflow_runs ?? [];
  const out: Obj[] = [];
  // Per-run results so one failed POST never hides approvals already granted on other runs.
  for (const run of runs) {
    if (run.head_sha !== head || run.event !== "pull_request") continue;
    try {
      const pending: Obj[] = JSON.parse(api([`repos/${repository}/actions/runs/${run.id}/pending_deployments`]));
      const targets = pending.filter((p) => environments.has(p.environment?.name) && p.current_user_can_approve === true);
      if (!targets.length) continue;
      const body = JSON.stringify({
        environment_ids: targets.map((p) => p.environment.id),
        state: "approved",
        comment: `ledger approved ${head}${row.approval?.review_url ? ` (${row.approval.review_url})` : ""}`,
      });
      api(["-X", "POST", `repos/${repository}/actions/runs/${run.id}/pending_deployments`], body);
      out.push({ url: row.url, result: "deployment-approved", run: run.html_url ?? run.id, environments: targets.map((p) => p.environment.name) });
    } catch (e) {
      out.push({ url: row.url, result: "fail", run: run.html_url ?? run.id, reason: (e as Error).message });
    }
  }
  return out;
}

export function deploymentRows(rows: Obj[], environments: Set<string>, viewer: View = (r, n) => mergeView(r, n), api: Api = ghApi): Obj[] {
  const out: Obj[] = [];
  for (const row of rows.filter((r) => r.status === "approved" || (r.status === "queued" && r.approval))) {
    try {
      const [repository, number] = parsePrUrl(row.url);
      const { live } = viewer(repository, number);
      if (mergeCandidate(row, live)) continue;
      out.push(...approveDeployments(row, live, environments, api));
    } catch (e) {
      out.push({ url: row.url, result: "fail", reason: (e as Error).message });
    }
  }
  return out;
}

export function commandApproveDeployments(args: { ledger: string }): void {
  const envs = localConfig().deployment_environments;
  if (!Array.isArray(envs) || !envs.length) return;
  for (const event of deploymentRows(readLedger(args.ledger), new Set(envs.map(String)))) printJson(event);
}
