import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { verifyLocalRecovery } from "./deliveryctl.ts";
import { parseTime, stableStringify, type Obj as Row } from "./lib/util.ts";
import type { RunRecord } from "./lib/run-budget.ts";
import { signedEvidence, type Evidence } from "./operational-receipts.ts";
import { mergeBlocks } from "../../packages/core/src/review-action.ts";
import { loadArtifact } from "./reviewctl/core.ts";
import { FAIL_STREAK, results } from "./worker-health.ts";

function lines(text: string | null, transitions = false): Row[] | null {
  if (text === null) return null;
  const rows: Row[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim() || (transitions && !/WORKER_(FAILING|RECOVERED)/.test(line))) continue;
    try {
      const row = JSON.parse(line);
      if (!transitions || ["WORKER_FAILING", "WORKER_RECOVERED"].includes(row.event)) rows.push(row);
    } catch { throw new Error("Malformed operational record"); }
  }
  return rows;
}

function all<T>(rows: T[] | undefined, check: (row: T, index: number) => boolean) {
  if (!rows?.length) return null;
  try { return rows.every(check); } catch { return false; }
}

function coverage(log: string | null | undefined, transitions: Row[] | null, cutoff: number) {
  if (log == null || !transitions) return null;
  const expected: { event: string; results: Row[] }[] = [];
  let streak: Row[] = [];
  for (const line of log.split("\n")) {
    const result = results(line)[0];
    if (!result) {
      if (/"type"\s*:\s*"result"/.test(line)) return null;
      continue;
    }
    const entry = { sha256: result.digest, error: result.error };
    if (result.error) {
      streak.push(entry);
      if (streak.length === FAIL_STREAK) expected.push({ event: "WORKER_FAILING", results: streak.slice() });
    } else {
      if (streak.length >= FAIL_STREAK) expected.push({ event: "WORKER_RECOVERED", results: [entry] });
      streak = [];
    }
  }
  if (expected.length !== transitions.length) return null;
  let previous = 0;
  let since: string;
  return all(expected, (item, index) => {
    const row = transitions[index];
    const at = parseTime(row.at);
    if (at <= previous || at > cutoff) return false;
    previous = at;
    if (item.event === "WORKER_FAILING") since = row.at;
    return row.event === item.event && row.threshold === FAIL_STREAK && row.since === since &&
      stableStringify(row.results) === stableStringify(item.results);
  });
}

function recordedTime(value: unknown) {
  try { return parseTime(value); } catch { return null; }
}

type Sources = {
  root?: string; cutoff?: number; worker?: string | null; history?: Row[] | null;
  intake?: Row[] | null; evidence?: Evidence;
};

export function summarize(prs: Row[], runs: RunRecord[] | null, transitions: Row[] | null, sources: Sources = {}) {
  const { root, history, intake, cutoff = Date.now() * 1000, evidence = () => null } = sources;
  const approvals = prs.filter((row) => row.approval?.approved_at || row.approval?.write_outcome === "confirmed");
  const starts = runs?.filter((run) => run.event === "start");
  const security = starts?.filter((run) => run.kind === "security");
  const decisions = starts?.filter((run) => run.kind === "task" && run.decision?.by === "human");
  const recovered = prs.filter((row) => row.status === "completed" &&
    [row.delivery?.completion_sequence, row.delivery?.receipts].some((items) => Array.isArray(items) && items.some((item) => item?.type === "recovery")));
  const alerts = transitions?.filter((row) => row.event === "WORKER_FAILING" && row.results?.length === FAIL_STREAK && row.threshold === FAIL_STREAK && row.results.every((item: Row) => item.error === true));
  const outcomes = approvals.map((row): boolean | null => {
    const approval = row.approval;
    const gate = approval.gate ?? {};
    const approved = recordedTime(approval.approved_at);
    const evaluated = recordedTime(gate.evaluated_at);
    const blockers = [gate.failed, gate.pending, gate.unresolved_threads, gate.blocking_findings];
    const unstableOk = gate.merge_state === "UNSTABLE" && !mergeBlocks({ state: gate.merge_state, failed: gate.failed !== 0, pending: gate.pending !== 0,
      notGreen: Array.isArray(gate.observed_checks) && gate.observed_checks.some((c: Row) => c.state !== "success") }).state;
    if (approval.write_outcome === "rejected" || gate.change_requested === true ||
        blockers.some((count) => Number.isSafeInteger(count) && count > 0) ||
        gate.mergeable === "CONFLICTING" || (["DIRTY", "BEHIND", "DRAFT", "UNSTABLE"].includes(gate.merge_state) && !unstableOk) ||
        (approved !== null && approved > cutoff) || (evaluated !== null && evaluated > (approved ?? cutoff)) ||
        (Array.isArray(gate.observed_checks) && gate.checks_observed != null && gate.observed_checks.length !== gate.checks_observed)) return false;
    if (!root || !row.url || !gate.evidence_sha256) return null;
    if (!gate.evidence_path && row.evidence_sha256 && row.evidence_sha256 !== gate.evidence_sha256) return null;
    let artifact;
    try {
      artifact = loadArtifact({ url: row.url, evidence_path: gate.evidence_path ?? row.evidence_path, evidence_sha256: gate.evidence_sha256 }, root);
    } catch { return false; }
    if (!artifact) return null;
    const reviewed = recordedTime(artifact.reviewed_at);
    const verified = recordedTime(artifact.review_threads?.verified_at);
    if (artifact.verdict !== "approve" || (approval.head_sha && artifact.head_sha !== approval.head_sha) ||
        (approval.base_sha && artifact.base_sha !== approval.base_sha) ||
        [reviewed, verified].some((time) => time !== null && time > (evaluated ?? approved ?? cutoff))) return false;
    if (!approval.head_sha || !approval.base_sha || approval.write_outcome !== "confirmed" ||
        [approved, evaluated, reviewed, verified].includes(null) || gate.mergeable !== "MERGEABLE" ||
        (!["CLEAN", "BLOCKED", "HAS_HOOKS"].includes(gate.merge_state) && !unstableOk) ||
        !Number.isSafeInteger(gate.checks_observed) || gate.checks_observed <= 0 ||
        gate.change_requested !== false || !blockers.every((count) => count === 0)) return null;
    return true;
  });
  const verifiedGates = root ? outcomes.filter((result) => result === true).length : null;
  const gates = outcomes.includes(false) ? false : approvals.length && verifiedGates === approvals.length ? true : null;
  const prior = all(decisions, (run) => parseTime(run.decision!.at) < parseTime(run.at) && parseTime(run.at) <= cutoff);
  const linked = history ? all(decisions, (run) => {
    const answers = history.filter((answer) => answer.id === run.url && parseTime(answer.at) < parseTime(run.at));
    const answer = answers.sort((left, right) => parseTime(left.at) - parseTime(right.at)).at(-1);
    return !!answer && answer.by === "human" && answer.at === run.decision!.at && !!answer.choice && answer.choice !== "Hold" &&
      Array.isArray(answer.options) && answer.options.includes(answer.choice) &&
      answers.filter((entry) => entry.at === answer.at).length === 1 && parseTime(run.at) <= cutoff;
  }) : null;
  const matched = ({ origin, at }: RunRecord) => origin?.label === true && origin.author === true && origin.marker === true &&
    parseTime(origin.checked_at) <= parseTime(at) && parseTime(at) <= cutoff;
  const validStarts = all(starts, (run) => !!run.url && parseTime(run.at) <= cutoff);
  const validSecurity = all(security, (run) => !!run.url && parseTime(run.at) <= cutoff);
  return {
    "APPROVAL-EVIDENCE": {
      approvals: approvals.length,
      gate_records: approvals.filter((row) => row.approval.gate?.evaluated_at).length,
      verified_gate_records: verifiedGates,
      gates_revalidated: gates,
      required_ci_verified: gates ? evidence("required_ci_verified", approvals) : null,
    },
    "HUMAN-DECISION": {
      human_linked_starts: decisions?.length ?? null,
      all_linked_decisions_prior: prior,
      history_verified: linked,
      external_action_verified: prior && linked ? evidence("external_action_verified", decisions) : null,
    },
    "RUNNER-CREDENTIALS": {
      configured_starts: starts?.filter((run) => run.launch?.runner_configured === true).length ?? null,
      acquisition_verified: validStarts ? evidence("acquisition_verified", starts) : null,
      custody_verified: validStarts ? evidence("custody_verified", starts) : null,
    },
    "WORKER-MONITOR": {
      alerts: alerts?.length ?? null,
      paired_recoveries: alerts?.filter((alert) => transitions?.some((row) => row.event === "WORKER_RECOVERED" && row.since === alert.since && Date.parse(row.at) > Date.parse(alert.at) && row.results?.[0]?.error === false)).length ?? null,
      full_streak_coverage: coverage(sources.worker, transitions, cutoff),
    },
    "ESCALATION-ORIGIN": {
      starts: security?.length ?? null,
      matched_intake: security?.filter((run) => all([run], matched)).length ?? null,
      intake_verified: intake ? all(security, (run) => {
        const opened = intake.filter((item) => item.event === "opened" && item.url === run.url);
        return matched(run) && opened.length === 1 && opened[0].trusted === true &&
          parseTime(opened[0].at) <= parseTime(run.origin!.checked_at) && stableStringify(opened[0].origin) === stableStringify(run.origin);
      }) : null,
      rechecked_at_launch: validSecurity ? evidence("rechecked_at_launch", security) : null,
    },
    "ESCALATION-ACCESS": {
      restricted_arguments: security?.filter(({ launch }) => launch?.profile_selected === true && launch.deny_list_present === true).length ?? null,
      effective_read_only: validSecurity ? evidence("effective_read_only", security) : null,
      operations_verified: validSecurity ? evidence("operations_verified", security) : null,
    },
    "DELIVERY-RECOVERY": {
      recovery_completions: recovered.length,
      receipts_revalidated: root ? all(recovered, (row) => verifyLocalRecovery(row, root, cutoff)) : null,
    },
  };
}

export function snapshot(root: string, output: string, receipts?: string, publicKey?: string) {
  if (!!receipts !== !!publicKey) throw new Error("Receipts and public key must be supplied together");
  const db = new Database(join(root, "review-factory.db"), { readonly: true });
  try {
    const cutoff = Date.now() * 1000;
    const observed_at = Math.floor(cutoff / 1_000_000);
    const table = (name: string): Row[] | null =>
      db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)
        ? db.query<{ data: string }, []>(`SELECT json(data) data FROM ${name} ORDER BY pos`).all().map(({ data }) => JSON.parse(data))
        : null;
    const rows = table("pull_requests") ?? [];
    if (!rows.length) throw new Error("No pull request records");
    const log = (name: string) => existsSync(join(root, "logs", name)) ? readFileSync(join(root, "logs", name), "utf8") : null;
    const counts = summarize(rows, table("runs") as RunRecord[] | null,
      lines(log("reviewctl-serve.error.log"), true), {
        root: realpathSync(root), cutoff, worker: log("review-poller/worker.log"),
        history: table("task_decisions"), intake: table("security_escalations"),
        evidence: receipts && publicKey ? signedEvidence(JSON.parse(readFileSync(receipts, "utf8")), readFileSync(publicKey, "utf8"), cutoff) : undefined,
      });
    mkdirSync(output, { mode: 0o700 });
    for (const [name, fields] of Object.entries(counts)) {
      writeFileSync(join(output, `${name}.json`), JSON.stringify({ observed_at, ...fields }) + "\n", { flag: "wx", mode: 0o600 });
    }
  } finally { db.close(); }
}

if (import.meta.main) {
  const [root, output, receipts, publicKey] = Bun.argv.slice(2);
  if (!root || !output) throw new Error("Usage: operational-snapshot.ts ROOT NEW_DIRECTORY [RECEIPTS PUBLIC_KEY]");
  snapshot(root, output, receipts, publicKey);
}
