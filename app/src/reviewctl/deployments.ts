// Approves GitHub environment deployment reviews (e.g. review-gate, plan-reviewed) on PRs this ledger verified.
// Such a gate lets PR code run with environment secrets, so only a run for the exact head this ledger verified
// is approved, only for pull_request runs, and only for environments listed in deployment_environments.
// "Verified" has two stages: a waiting_ci row (the diff was reviewed and only CI is outstanding) and an approved row.
// The first stage is what lets a gate that precedes the CI results (a terraform plan) open at all; the PR itself
// is approved only after those results exist.
// Opt-in with deployment_environments = [...]; reviewctl-serve runs it with GHTKN_APP = deployment_app (a user token).
import { isRelevant } from "../../../packages/core/src/review-target.ts";
import { mergeView } from "../authored-prs.ts";
import { localConfig } from "../lib/org.ts";
import { exec } from "../lib/util.ts";
import { currentGeneration, parsePrUrl, printJson, readLedger } from "./core.ts";
import { mergeCandidate, type View } from "./merge.ts";

type Obj = Record<string, any>;
export type Api = (args: string[], input?: string) => string;

const ghApi: Api = (args, input) => {
  const r = exec(["gh", "api", ...args, ...(input === undefined ? [] : ["--input", "-"])], { input, timeoutMs: 120_000 });
  if (r.code !== 0) throw new Error(`gh api ${args.at(-1)} failed${r.timedOut ? " (timeout)" : ""}: ${r.stderr.split("\n").filter((l) => !/WRN|agent-guard/.test(l)).join(" ").trim()}`);
  return r.stdout;
};

/** How the ledger vouches for the head: a posted approval, or a clean diff review that only waits on CI. */
export function verifiedStage(row: Obj, live: Obj): "approved" | "reviewed" | null {
  if (live.state !== "OPEN" || live.isDraft) return null;
  if (!mergeCandidate(row, live)) return "approved";
  const d = row.decision;
  if (row.status === "waiting_ci" && d?.action === "wait_ci" && currentGeneration(row, d) &&
      d.evidence_sha256 && d.evidence_sha256 === row.evidence_sha256 &&
      d.head_sha && d.head_sha === live.headRefOid && d.base_sha && d.base_sha === live.baseRefOid &&
      row.live?.headRefOid === d.head_sha && row.live.baseRefOid === d.base_sha) return "reviewed";
  return null;
}

/** A run cancelled before any job started: the shape of a gate whose approval expired. One re-run per run, never a loop. */
function expiredGateRuns(api: Api, repository: string, head: string): Obj[] {
  const runs: Obj[] = JSON.parse(api([`repos/${repository}/actions/runs?head_sha=${head}&status=completed&event=pull_request&per_page=100`])).workflow_runs ?? [];
  return runs.filter((r) => r.head_sha === head && r.event === "pull_request" && r.conclusion === "cancelled" && (r.run_attempt ?? 1) === 1);
}

function rerunExpired(row: Obj, head: string, api: Api): Obj[] {
  const [repository] = parsePrUrl(row.url);
  const out: Obj[] = [];
  for (const run of expiredGateRuns(api, repository, head)) {
    try {
      const jobs: Obj[] = JSON.parse(api([`repos/${repository}/actions/runs/${run.id}/jobs`])).jobs ?? [];
      const neverStarted = jobs.some((j) => j.conclusion === "cancelled" && !(j.steps ?? []).length);
      if (!neverStarted) continue;
      api(["-X", "POST", `repos/${repository}/actions/runs/${run.id}/rerun`], "{}");
      out.push({ url: row.url, result: "deployment-rerun", run: run.html_url ?? run.id, reason: "cancelled before any job started (approval likely expired)" });
    } catch (e) {
      out.push({ url: row.url, result: "fail", run: run.html_url ?? run.id, reason: (e as Error).message });
    }
  }
  return out;
}

export function approveDeployments(row: Obj, live: Obj, environments: Set<string>, api: Api, stage: "approved" | "reviewed" = "approved"): Obj[] {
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
      // A gate left waiting in silence looks like a ledger that is not watching: say why it stays closed.
      for (const p of pending.filter((p) => !targets.includes(p))) {
        const reason = !environments.has(p.environment?.name) ? "environment not in deployment_environments" : "deployment_app cannot approve this environment";
        out.push({ url: row.url, result: "skip", run: run.html_url ?? run.id, environments: [p.environment?.name], reason });
      }
      if (!targets.length) continue;
      const body = JSON.stringify({
        environment_ids: targets.map((p) => p.environment.id),
        state: "approved",
        comment: stage === "approved"
          ? `ledger approved ${head}${row.approval?.review_url ? ` (${row.approval.review_url})` : ""}`
          : `ledger reviewed the diff of ${head}; only CI is outstanding`,
      });
      api(["-X", "POST", `repos/${repository}/actions/runs/${run.id}/pending_deployments`], body);
      out.push({ url: row.url, result: "deployment-approved", run: run.html_url ?? run.id, environments: targets.map((p) => p.environment.name), stage });
    } catch (e) {
      out.push({ url: row.url, result: "fail", run: run.html_url ?? run.id, reason: (e as Error).message });
    }
  }
  return out;
}

export function deploymentRows(rows: Obj[], environments: Set<string>, viewer: View = (r, n) => mergeView(r, n), api: Api = ghApi): Obj[] {
  const out: Obj[] = [];
  for (const row of rows.filter((r) => isRelevant(r) && (r.status === "approved" || r.status === "waiting_ci" || (r.status === "queued" && r.approval)))) {
    try {
      const [repository, number] = parsePrUrl(row.url);
      const { live } = viewer(repository, number);
      const stage = verifiedStage(row, live);
      if (!stage) continue;
      out.push(...approveDeployments(row, live, environments, api, stage), ...rerunExpired(row, live.headRefOid, api));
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
