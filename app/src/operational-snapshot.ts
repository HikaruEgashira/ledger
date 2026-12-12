import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RunRecord } from "./lib/run-budget.ts";

type Row = Record<string, any>;

function lines(path: string, transitions = false): Row[] | null {
  if (!existsSync(path)) return null;
  const rows: Row[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim() || (transitions && !/^\{"event":"WORKER_(FAILING|RECOVERED)"/.test(line))) continue;
    try { rows.push(JSON.parse(line)); } catch { throw new Error("Malformed operational record"); }
  }
  return rows;
}

export function summarize(prs: Row[], runs: RunRecord[] | null, transitions: Row[] | null) {
  const approvals = prs.filter((row) => row.approval?.approved_at);
  const starts = runs?.filter((run) => run.event === "start");
  const security = starts?.filter((run) => run.kind === "security");
  const decisions = starts?.filter((run) => run.kind === "task" && run.decision?.by === "human");
  const recovered = prs.filter((row) => row.status === "completed" && row.delivery?.completion_sequence?.some((item: Row) => item.type === "recovery"));
  const alerts = transitions?.filter((row) => row.event === "WORKER_FAILING" && row.results?.length === row.threshold && row.threshold > 0 && row.results.every((item: Row) => item.error === true));
  return {
    "APPROVAL-EVIDENCE": {
      approvals: approvals.length,
      gate_records: approvals.filter((row) => row.approval.gate?.evaluated_at).length,
      required_ci_verified: null,
    },
    "HUMAN-DECISION": {
      human_linked_starts: decisions?.length ?? null,
      all_linked_decisions_prior: decisions?.length ? decisions.every((run) => Date.parse(run.decision!.at) < Date.parse(run.at)) : null,
      external_action_verified: null,
    },
    "RUNNER-CREDENTIALS": {
      configured_starts: starts?.filter((run) => run.launch?.runner_configured === true).length ?? null,
      acquisition_verified: null, custody_verified: null,
    },
    "WORKER-MONITOR": {
      alerts: alerts?.length ?? null,
      paired_recoveries: alerts?.filter((alert) => transitions?.some((row) => row.event === "WORKER_RECOVERED" && row.since === alert.since && Date.parse(row.at) > Date.parse(alert.at) && row.results?.[0]?.error === false)).length ?? null,
      full_streak_coverage: null,
    },
    "ESCALATION-ORIGIN": {
      starts: security?.length ?? null,
      matched_intake: security?.filter(({ origin, at }) => origin?.label === true && origin.author === true && origin.marker === true && Date.parse(origin.checked_at) <= Date.parse(at)).length ?? null,
      rechecked_at_launch: null,
    },
    "ESCALATION-ACCESS": {
      restricted_arguments: security?.filter(({ launch }) => launch?.profile_selected === true && launch.deny_list_present === true).length ?? null,
      effective_read_only: null, operations_verified: null,
    },
    "DELIVERY-RECOVERY": {
      recovery_completions: recovered.length,
      receipts_revalidated: null,
    },
  };
}

export function snapshot(root: string, output: string) {
  const db = new Database(join(root, "review-factory.db"), { readonly: true });
  try {
    const observed_at = Math.floor(Date.now() / 1000);
    const rows = db.query<{ data: string }, []>("SELECT data FROM records WHERE file = 'pull_requests.jsonl'").all();
    if (!rows.length) throw new Error("No pull request records");
    const counts = summarize(rows.map(({ data }) => JSON.parse(data)), lines(join(root, "logs/runs.jsonl")) as RunRecord[] | null,
      lines(join(root, "logs/reviewctl-serve.error.log"), true));
    mkdirSync(output, { mode: 0o700 });
    for (const [name, fields] of Object.entries(counts)) {
      writeFileSync(join(output, `${name}.json`), JSON.stringify({ observed_at, ...fields }) + "\n", { flag: "wx", mode: 0o600 });
    }
  } finally { db.close(); }
}

if (import.meta.main) {
  const [root, output] = Bun.argv.slice(2);
  if (!root || !output) throw new Error("Usage: operational-snapshot.ts ROOT NEW_DIRECTORY");
  snapshot(root, output);
}
