import { investigate } from "./delivery-investigate.ts";
import { recordInvestigation } from "./deliveryctl.ts";
import { argv, providerHolds, type Job } from "./queue.ts";
import { productionActions } from "./deliveryctl.ts";
import { productionSummary } from "../webui/dashboard.ts";
import { owedLedger } from "../../skills/doctor/doctor.ts";
import { updateMap } from "./lib/store.ts";
import * as util from "./lib/util.ts";
import { summarize } from "./operational-snapshot.ts";
import { sha256, stableStringify } from "./lib/util.ts";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, mock, spyOn, setDefaultTimeout, setSystemTime } from "bun:test";
import { backlogHeld, deliveryTargets, deliveryArgs } from "./delivery-work.ts";
import { plan as queuePlan } from "./queue.ts";
import { completionGaps, timeoutReason, main, removePartialPacks, setRoot } from "./deliveryctl.ts";
import {
  MINUTE,
  nowMicros,
  timestamp,
} from "./lib/util.ts";
import { deriveDeliveryStatus, deliveryPlanDigest, newRow, readLedger, writeLedger } from "./reviewctl/core.ts";

// Each test spawns git many times, past the default 5 s on a busy host.
setDefaultTimeout(30_000);

const URL = "https://github.com/example-org/x/pull/1";
const A = "a".repeat(40);
const B = "b".repeat(40);
const ago = (min: number) => timestamp(nowMicros() - min * MINUTE);

let root: string;
let ledger: string;
let out: string[];

function git(...args: string[]): string {
  return execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", "-C", join(root, "repositories/example-org/x"), ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  }).trim();
}

function plan(mode: "github-actions" | "not_applicable") {
  return mode === "not_applicable"
    ? {
        release: { mode, reason: "docs only" },
        monitoring: { window_minutes: 30, signals: [] },
        recovery: { preferred_strategy: "not_applicable", procedure: [], verification: [], human_boundaries: [] },
      }
    : {
        release: { mode, identifier: "deploy", environment: "production" },
        monitoring: {
          window_minutes: 30,
          signals: [{ name: "errors", source: "siem", healthy_when: "low", failure_when: "high" }],
        },
        recovery: {
          preferred_strategy: "rollback",
          procedure: ["revert"],
          verification: ["check"],
          human_boundaries: ["irreversible-data-loss"],
        },
      };
}

function seed(mode: "github-actions" | "not_applicable", mergeSha: string, status = "merged_waiting_release", mergedMin = 180) {
  const p = plan(mode);
  const row = {
    ...newRow(URL, 50),
    status,
    approval: { base_sha: A, head_sha: B, delivery_plan: p, delivery_plan_sha256: deliveryPlanDigest(p) },
    delivery: { merge: { commit_sha: mergeSha, merged_at: ago(mergedMin) } },
  };
  writeLedger(ledger, [row]);
}

function receipt(name: string, body: object): string {
  const path = join(root, "delivery-artifacts", name);
  writeFileSync(path, JSON.stringify({ schema_version: 1, url: URL, ...body }));
  return path;
}

const run = (...argv: string[]) => main(["--ledger", ledger, ...argv]);
const lastJson = () => JSON.parse(out.at(-1)!);

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "deliveryctl-")));
  ledger = join(root, "pull_requests");
  setRoot(root);
  mkdirSync(join(root, "delivery-artifacts"));
  mkdirSync(join(root, "repositories/example-org/x"), { recursive: true });
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "merge");
  git("commit", "-q", "--allow-empty", "-m", "release");
  const gh = join(root, "gh");
  writeFileSync(
    gh,
    `#!/bin/sh\ncase "$1 $2" in\n"run view") if test -f "${root}/run-$3-$5.json"; then cat "${root}/run-$3-$5.json"; else cat "${root}/run.json"; fi;;\n"run list") cat "${root}/runs.json";;\n"pr comment") echo "${URL}#issuecomment-1";;\n*) exit 1;;\nesac\n`,
  );
  chmodSync(gh, 0o755);
  process.env.REVIEWCTL_GH = gh;
  out = [];
  spyOn(process.stdout, "write").mockImplementation((s: unknown) => (out.push(String(s).trim()), true));
  spyOn(process.stderr, "write").mockImplementation((s: unknown) => (out.push(String(s).trim()), true));
});

afterEach(() => {
  setSystemTime();
  mock.restore();
  delete process.env.REVIEWCTL_GH;
});

describe("deliveryctl", () => {
  it("completes a not_applicable delivery from due --auto", () => {
    seed("not_applicable", A);
    expect(run("due", "--auto")).toBe(0);
    expect(lastJson()).toEqual({ action: "completed", url: URL });
    expect(readLedger(ledger)[0].status).toBe("completed");
  });

  it("shares failed workflow lookups within a pass and retries next pass", () => {
    seed("github-actions", A);
    const [first] = readLedger(ledger);
    const secondUrl = "https://github.com/example-org/x/pull/2";
    writeLedger(ledger, [first, { ...first, url: secondUrl, pr_number: 2 }]);
    const calls = join(root, "run-list.calls");
    writeFileSync(join(root, "gh"), `#!/bin/sh
echo lookup >> "${calls}"
echo 'HTTP 502: Bad Gateway' >&2
exit 1
`);

    expect(run("due", "--auto")).toBe(0);
    expect(readFileSync(calls, "utf8")).toBe("lookup\n");
    expect(out.map((line) => JSON.parse(line).url)).toEqual([URL, secondUrl]);
    expect(readLedger(ledger).every((row) => row.last_error.includes("HTTP 502"))).toBe(true);

    out.length = 0;
    expect(run("due", "--auto")).toBe(0);
    expect(readFileSync(calls, "utf8")).toBe("lookup\nlookup\n");
    expect(out).toEqual([]);
  });

  it("defers only a timed-out fetch and continues with the next delivery", () => {
    seed("github-actions", A);
    const [first] = readLedger(ledger);
    seed("not_applicable", B);
    const [second] = readLedger(ledger);
    writeLedger(ledger, [first, { ...second, pr_number: 2, url: URL.replace("pull/1", "pull/2") }]);
    writeFileSync(join(root, "runs.json"), JSON.stringify([{ headSha: B, createdAt: ago(30), attempt: 1, databaseId: 8 }]));
    const exec = util.exec;
    let fetches = 0;
    spyOn(util, "exec").mockImplementation((cmd, opts) => {
      if (cmd[0] !== "git" || !cmd.includes("fetch")) return exec(cmd, opts);
      fetches++;
      return { code: 1, stdout: "", stderr: "", timedOut: true };
    });
    expect(run("due", "--auto")).toBe(0);
    const [timedOut, completed] = readLedger(ledger);
    expect(timedOut.last_error).toContain("repository fetch timed out");
    expect(Date.parse(timedOut.delivery.next_check_at)).toBeGreaterThan(Date.now() + 9 * 60_000);
    expect(timedOut.delivery.investigation).toBeUndefined();
    expect(completed.status).toBe("completed");
    expect(run("due", "--auto")).toBe(0);
    expect(fetches).toBe(1);
    updateMap(join(root, "delivery_fetch_pauses"), (m) => { m["example-org/x"].until = 0; return m; });
    timedOut.delivery.next_check_at = ago(1);
    writeLedger(ledger, [timedOut, completed]);
    writeFileSync(join(root, "runs.json"), "[]");
    expect(run("due", "--auto")).toBe(0);
    const [retried] = readLedger(ledger);
    expect(retried.last_error).toBeNull();
    expect(retried.delivery.next_check_at).toBeUndefined();
    expect(retried.delivery.investigation).toBeUndefined();
  });

  it("queues a missing workflow for investigation and resumes after correction", () => {
    seed("github-actions", A);
    const calls = join(root, "lookups");
    writeFileSync(join(root, "gh"), `#!/bin/sh
echo "$*" >> "${calls}"
echo 'could not find any workflows named deploy' >&2
exit 1
`);
    expect(run("due", "--auto")).toBe(0);
    const row = readLedger(ledger)[0];
    expect(row.status).toBe("merged_waiting_release");
    expect(row.last_error).toContain("replan");
    const jobs = deliveryTargets([row]);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.url).toBe(URL);
    expect(run("due", "--auto")).toBe(0);
    expect(readFileSync(calls, "utf8").trim().split("\n")).toHaveLength(1);
    const corrected = plan("github-actions");
    corrected.release.identifier = "publish";
    const correction = {
      type: "delivery_plan_correction", observed_at: ago(1), merge_sha: A,
      approval_base_sha: A, approval_head_sha: B, previous_delivery_plan_sha256: row.approval.delivery_plan_sha256,
      reason_code: "incorrect-release-path", evidence: ["workflow renamed"], delivery_plan: corrected,
    };
    expect(run("replan", URL, receipt("plan.json", correction))).toBe(0);
    expect(deliveryTargets(readLedger(ledger))).toEqual([]);
    expect(run("replan", URL, receipt("other.json", { ...correction, evidence: ["another correction"] }))).not.toBe(0);
    expect(run("due", "--auto")).toBe(0);
    expect(readFileSync(calls, "utf8").trim().split("\n")[1]).toContain("--workflow publish");
    const closed = readLedger(ledger)[0];
    expect(closed.status).toBe("merged_waiting_release");
    expect(deliveryTargets([closed])).toHaveLength(1);
    expect(closed.last_error).toContain("replan");
    expect(closed.delivery.missing_workflow).toBe("publish");
    const next = { ...correction, previous_delivery_plan_sha256: deliveryPlanDigest(corrected),
      delivery_plan: { ...corrected, release: { ...corrected.release, identifier: "prod" } } };
    expect(run("replan", URL, receipt("next.json", next))).toBe(0);
    expect(run("due", "--auto")).toBe(0);
    expect(readFileSync(calls, "utf8")).toContain("--workflow prod");
    expect(readLedger(ledger)[0].delivery.missing_workflow).toBe("prod");
    writeFileSync(join(root, "delivery-artifacts/plan.json"), "{}");
    expect(run("replan", URL, receipt("next.json", next))).not.toBe(0);
    expect(out.at(-1)).toContain("correction changed");
  });

  it("keeps late releases, seven-day plans and recovery verification due", () => {
    for (const [status, type, age] of [
      ["post_release_monitoring", "release", 6 * 1440],
      ["recovered_monitoring", "recovery", 1],
    ] as const) {
      seed("github-actions", A, status, 11 * 1440);
      const row = readLedger(ledger)[0];
      row.approval.delivery_plan.monitoring.window_minutes = 10080;
      row.approval.delivery_plan_sha256 = deliveryPlanDigest(row.approval.delivery_plan);
      row.delivery.receipts = [{ type: "release", status: "succeeded", observed_at: ago(10 * 1440) },
        { type, status: "succeeded", observed_at: ago(age) }];
      writeLedger(ledger, [row]);
      for (const args of [["due"], ["due", "--auto"]]) {
        expect(run(...args)).toBe(0);
        if (args.length === 1) expect(lastJson().status).toBe(status);
      }
      expect(readLedger(ledger)[0].status).toBe(status);
      expect(deliveryTargets(readLedger(ledger))).toEqual([]);
      const end = Date.parse(row.delivery.receipts[1].observed_at) + 10 * 86400000;
      expect(timeoutReason(row, end)).toBeNull();
      expect(timeoutReason(row, end + 1)).toContain("evidence incomplete");
    }
  });

  it("queues an investigation after seven days without abandoning the release", () => {
    seed("github-actions", A, "merged_waiting_release", 4 * 1440);
    writeFileSync(join(root, "runs.json"), "[]");
    expect(run("due", "--auto")).toBe(0);
    const row = readLedger(ledger)[0];
    expect(row.status).toBe("merged_waiting_release");
    row.delivery.merge.merged_at = ago(8 * 1440);
    writeLedger(ledger, [row]);
    expect(run("due", "--auto")).toBe(0);
    const stopped = readLedger(ledger)[0];
    expect(stopped.status).toBe("merged_waiting_release");
    expect(stopped.delivery.investigation).toContain("7 days");
    expect(deliveryTargets([stopped])).toHaveLength(1);
    expect(run("due")).toBe(0);
    expect(lastJson().url).toBe(URL);
  });

  it("rechecks an uncorrected workflow and keeps the job visible", () => {
    seed("github-actions", A, "merged_waiting_release", 8 * 1440);
    const row = readLedger(ledger)[0];
    row.delivery.missing_workflow = "deploy";
    writeLedger(ledger, [row]);
    expect(run("due", "--auto")).toBe(0);
    expect(deliveryTargets(readLedger(ledger))).toHaveLength(1);
  });

  it("investigates a missing correction without abandoning the delivery", () => {
    seed("github-actions", A, "post_release_monitoring", 8 * 1440);
    const rows = readLedger(ledger);
    rows[0].delivery.plan_correction = { path: "delivery-artifacts/missing.json", sha256: "0".repeat(64) };
    writeLedger(ledger, rows);
    expect(run("due", "--auto")).toBe(0);
    expect(readLedger(ledger)[0].status).toBe("post_release_monitoring");
    expect(deliveryTargets(readLedger(ledger))).toHaveLength(1);
  });

  it("keeps dispatching an old recovering delivery to the agent", () => {
    seed("github-actions", A, "recovering", 20 * 24 * 60);
    expect(run("due", "--auto")).toBe(0);
    const row = readLedger(ledger)[0];
    expect(row.status).toBe("recovering");
    expect(row.last_error ?? "").not.toContain("gave up");
    expect(out.join("\n")).toContain('"status":"recovering"');
    expect(deliveryTargets([row])).toHaveLength(1);
  });

  it("abandons merges we never approved", () => {
    seed("not_applicable", A);
    const rows = readLedger(ledger);
    delete rows[0].approval;
    writeLedger(ledger, rows);
    expect(run("due", "--auto")).toBe(0);
    expect(readLedger(ledger)[0].status).toBe("delivery_abandoned");
    expect(run("due", "--auto")).toBe(0);
    expect(deliveryTargets(readLedger(ledger))).toEqual([]);
  });

  it("preserves receipt bindings across corrections and follows the new workflow", () => {
    const merge = git("rev-parse", "HEAD~1"), release = git("rev-parse", "HEAD");
    seed("github-actions", merge);
    const original = plan("github-actions");
    const amend = (previous: util.Obj, identifier: string, changes = {}) => {
      const p = { ...original, release: { ...original.release, identifier }, ...changes };
      const path = receipt(identifier + ".json", { type: "delivery_plan_correction", observed_at: ago(1), merge_sha: merge,
        approval_base_sha: A, approval_head_sha: B, previous_delivery_plan_sha256: deliveryPlanDigest(previous),
        reason_code: "incorrect-release-path", evidence: ["workflow renamed"], delivery_plan: p });
      return { p, path };
    };
    const start = (id: number, name: string) => {
      const url = "https://github.com/example-org/x/actions/runs/" + id;
      writeFileSync(join(root, `run-${id}-1.json`), JSON.stringify({ attempt: 1, databaseId: id, headSha: release, url, workflowName: name }));
      return receipt(id + ".json", { type: "release", merge_sha: merge, release_id: String(id), release_attempt: 1, release_identifier: name,
        environment: "production", commit_sha: release, release_url: url, evidence: ["run"], observed_at: ago(120 - id), status: "started" });
    };
    expect(run("record", URL, start(7, "deploy"))).toBe(0);
    const first = amend(original, "publish");
    expect(run("replan", URL, first.path)).toBe(0);
    expect(run("record", URL, start(8, "publish"))).toBe(0);
    for (const changes of [{ monitoring: { ...original.monitoring, window_minutes: 1 } },
        { release: { ...original.release, environment: "other" } }, { recovery: { ...original.recovery, human_boundaries: [] } }])
      expect(run("replan", URL, amend(first.p, "bad", changes).path)).not.toBe(0);
    const second = amend(first.p, "prod");
    expect(run("replan", URL, second.path)).toBe(0);
    expect(run("complete", URL)).toBe(2);
    writeFileSync(join(root, "runs.json"), "[]");
    expect(run("due", "--auto")).toBe(0);
    expect(readLedger(ledger)[0].last_error).toBeNull();
    expect(run("record", URL, join(root, "delivery-artifacts/7.json"))).toBe(0);
    expect(lastJson().action).toBe("already_recorded");
    const [row] = readLedger(ledger);
    expect(row.delivery.receipts.map((e: any) => e.delivery_plan_sha256)).toEqual([deliveryPlanDigest(original), deliveryPlanDigest(first.p)]);
    row.delivery.receipts[1].delivery_plan_sha256 = deliveryPlanDigest(original);
    writeLedger(ledger, [row]);
    expect(run("complete", URL)).toBe(1);
    expect(out.at(-1)).toContain("bound to a different delivery plan");
  });

  it("records a GitHub Actions release and observation, then completes", () => {
    const merge = git("rev-parse", "HEAD~1");
    const release = git("rev-parse", "HEAD");
    seed("github-actions", merge);
    const runUrl = "https://github.com/example-org/x/actions/runs/7";
    const rel = { type: "release", merge_sha: merge, release_id: "7", release_attempt: 1, release_identifier: "deploy", environment: "production", commit_sha: release, release_url: runUrl, evidence: ["run"] };
    writeFileSync(join(root, "run.json"), JSON.stringify({ attempt: 1, conclusion: "success", databaseId: 7, headSha: release, status: "completed", url: runUrl, workflowName: "deploy" }));
    expect(run("record", URL, receipt("s.json", { ...rel, observed_at: ago(120), status: "started" }))).toBe(0);
    expect(readLedger(ledger)[0].status).toBe("release_in_progress");
    expect(run("record", URL, receipt("ok.json", { ...rel, observed_at: ago(100), status: "succeeded" }))).toBe(0);
    expect(readLedger(ledger)[0].status).toBe("post_release_monitoring");

    expect(run("complete", URL)).toBe(2);
    expect(lastJson().missing).toEqual(["latest post-release observation is not healthy"]);

    const obs = receipt("obs.json", {
      type: "observation", merge_sha: merge, observed_at: ago(50), phase: "post_release", status: "healthy",
      started_at: ago(95), ended_at: ago(55), log_source: "siem", issues: [],
      signals: [{ name: "errors", source: "siem", healthy: true, evidence: "flat" }],
    });
    expect(run("record", URL, obs)).toBe(0);
    expect(run("record", URL, obs)).toBe(0);
    expect(lastJson().action).toBe("already_recorded");
    expect(run("complete", URL)).toBe(0);
    expect(lastJson()).toEqual({ action: "completed", url: URL });
    expect(run("complete", URL)).toBe(0);
    expect(lastJson().action).toBe("already_completed");
    expect(run("due")).toBe(0);
  });

  it("rejects a pull request run as a release", () => {
    const merge = git("rev-parse", "HEAD~1");
    const release = git("rev-parse", "HEAD");
    seed("github-actions", merge);
    const runUrl = "https://github.com/example-org/x/actions/runs/7";
    writeFileSync(join(root, "run.json"), JSON.stringify({ attempt: 1, conclusion: "success", databaseId: 7, event: "pull_request", headSha: release, status: "completed", url: runUrl, workflowName: "deploy" }));
    const rel = { type: "release", merge_sha: merge, release_id: "7", release_attempt: 1, release_identifier: "deploy", environment: "production", commit_sha: release, release_url: runUrl, evidence: ["run"] };
    expect(run("record", URL, receipt("s.json", { ...rel, observed_at: ago(120), status: "started" }))).toBe(1);
    expect(out.at(-1)).toContain("pull request run is not a release");
  });

  describe("direct observation", () => {
    let merge: string;
    const check = { name: "export", method: "http-get", target: "https://app.example.com/export", expected: "200 with tax", actual: "200 with tax", healthy: true };
    const direct = (over: object = {}) => ({
      type: "observation", merge_sha: merge, observed_at: ago(97), phase: "post_release", status: "healthy",
      started_at: ago(99), ended_at: ago(98), log_source: "direct", issues: [], checks: [check], ...over,
    });
    beforeEach(() => {
      merge = git("rev-parse", "HEAD~1");
      const release = git("rev-parse", "HEAD");
      seed("github-actions", merge);
      const url = "https://github.com/example-org/x/actions/runs/7";
      const rel = { type: "release", merge_sha: merge, release_id: "7", release_attempt: 1, release_identifier: "deploy", environment: "production", commit_sha: release, release_url: url, evidence: ["run"] };
      writeFileSync(join(root, "run.json"), JSON.stringify({ attempt: 1, conclusion: "success", databaseId: 7, headSha: release, status: "completed", url, workflowName: "deploy" }));
      expect(run("record", URL, receipt("s.json", { ...rel, observed_at: ago(120), status: "started" }))).toBe(0);
      expect(run("record", URL, receipt("ok.json", { ...rel, observed_at: ago(100), status: "succeeded" }))).toBe(0);
    });

    it("does not complete the corrected path with a previous workflow's success", () => {
      const previous = plan("github-actions");
      const corrected = { ...previous, release: { ...previous.release, identifier: "actual" } };
      expect(run("record", URL, receipt("d.json", direct()))).toBe(0);
      expect(run("replan", URL, receipt("correct.json", { type: "delivery_plan_correction", observed_at: ago(1), merge_sha: merge,
        approval_base_sha: A, approval_head_sha: B, previous_delivery_plan_sha256: deliveryPlanDigest(previous),
        reason_code: "incorrect-release-path", evidence: ["wrong workflow"], delivery_plan: corrected }))).toBe(0);
      expect(run("complete", URL)).toBe(2);
      expect(lastJson().missing).toEqual(["successful release"]);
      expect(readLedger(ledger)[0].status).toBe("merged_waiting_release");
    });

    it("completes from a read-only check without a 30-minute window or SIEM signals", () => {
      expect(run("record", URL, receipt("d.json", direct()))).toBe(0);
      expect(run("complete", URL)).toBe(0);
      expect(readLedger(ledger)[0].status).toBe("completed");
    });

    it("keeps the window for SIEM monitoring", () => {
      const signals = [{ name: "errors", source: "siem", healthy: true, evidence: "flat" }];
      expect(run("record", URL, receipt("d.json", direct({ log_source: "siem", checks: undefined, signals })))).toBe(1);
      expect(out.at(-1)).toBe("error: healthy observation window is too short");
    });

    it("does not complete from a check made before the release succeeded", () => {
      expect(run("record", URL, receipt("d.json", direct({ started_at: ago(110) })))).toBe(0);
      expect(run("complete", URL)).toBe(2);
      expect(lastJson().missing).toEqual(["post-release observation started before release success"]);
    });

    it("refuses missing, writing, loading, or unhealthy checks", () => {
      for (const [over, message] of [
        [{ checks: [] }, "direct observation requires at least one check"],
        [{ checks: [{ ...check, method: "http-post" }] }, "direct check method must be http-get, http-head, screen, read-command"],
        [{ checks: [{ ...check, actual: "" }] }, "check actual must be a non-empty string"],
        [{ checks: [{ ...check, healthy: false }] }, "healthy observation contains an unhealthy check"],
        [{ log_source: "datadog" }, "observation log_source must be siem or direct"],
      ] as const) {
        expect(run("record", URL, receipt("d.json", direct(over)))).toBe(1);
        expect(out.at(-1)).toBe(`error: ${message}`);
      }
    });

    it("moves to recovery when a direct check fails", () => {
      const checks = [{ ...check, actual: "500", healthy: false }];
      expect(run("record", URL, receipt("d.json", direct({ status: "degraded", issues: ["export returns 500"], checks })))).toBe(0);
      expect(readLedger(ledger)[0].status).toBe("recovering");
    });
  });

  it("requires the checks a plan names as direct", () => {
    seed("github-actions", A);
    const [row] = readLedger(ledger);
    row.approval.delivery_plan.monitoring.signals[0].source = "direct";
    row.approval.delivery_plan_sha256 = deliveryPlanDigest(row.approval.delivery_plan);
    writeLedger(ledger, [row]);
    const observation = (name: string) => receipt("d.json", {
      type: "observation", merge_sha: A, observed_at: ago(97), phase: "post_release", status: "healthy", started_at: ago(99), ended_at: ago(98),
      log_source: "direct", issues: [], checks: [{ name, method: "screen", target: "t", expected: "e", actual: "a", healthy: true }],
    });
    expect(run("record", URL, observation("other"))).toBe(1);
    expect(out.at(-1)).toBe("error: direct checks do not cover the frozen plan (missing: errors)");
    expect(run("record", URL, observation("errors"))).toBe(0);
  });

  it("rejects a release whose commit does not contain the merge", () => {
    const merge = git("rev-parse", "HEAD");
    const older = git("rev-parse", "HEAD~1");
    seed("github-actions", merge);
    writeFileSync(join(root, "run.json"), JSON.stringify({ attempt: 1, conclusion: "success", databaseId: 7, headSha: older, status: "completed", url: "u", workflowName: "deploy" }));
    const path = receipt("bad.json", { type: "release", merge_sha: merge, observed_at: ago(10), status: "succeeded", release_id: "7", release_attempt: 1, release_identifier: "deploy", environment: "production", commit_sha: older, release_url: "u", evidence: ["e"] });
    expect(run("record", URL, path)).toBe(1);
    expect(out.at(-1)).toBe("error: release commit does not contain the reviewed merge commit");
  });

  it("dry-runs and refuses non-workspace execution for dispatch", () => {
    seed("github-actions", A, "post_release_monitoring");
    expect(run("dispatch", URL, "--reviewer", "alice", "--reason-code", "irreversible-data-loss", "--detail", "d")).toBe(1);
    expect(out.at(-1)).toBe("error: recovery dispatch requires a current adverse event");
    const other = join(root, "other");
    writeLedger(other, readLedger(ledger));
    expect(main(["--ledger", other, "dispatch", URL, "--reviewer", "alice", "--reason-code", "irreversible-data-loss", "--detail", "d", "--execute"])).toBe(1);
    expect(out.at(-1)).toBe("error: executed post-merge dispatch requires the workspace ledger");
    expect(run("reconcile-dispatch", URL, "--dispatch-sha256", "f".repeat(64), "--evidence", "e")).toBe(1);
    expect(out.at(-1)).toBe("error: no unique unknown post-merge dispatch is available to reconcile");
    expect(run("dispatch", URL, "--reviewer", "alice", "--reason-code", "bogus", "--detail", "d")).toBe(2);
  });

  it("requires recovery, postmortem and post-recovery observation after an adverse event", () => {
    const p = plan("github-actions");
    const r = (min: number, x: object) => ({ observed_at: ago(min), ...x });
    const rel = { type: "release", release_id: "7", release_attempt: 1, release_identifier: "deploy", environment: "production", commit_sha: A };
    const receipts = [r(100, { ...rel, status: "started" }), r(90, { ...rel, status: "succeeded" }), r(80, { type: "incident" })];
    const [gaps] = completionGaps(receipts, p);
    expect(gaps).toEqual(["latest recovery after the latest adverse event is not succeeded"]);
    const recovered = [...receipts, r(60, { type: "recovery", status: "succeeded", completed_at: ago(61) }),
      r(50, { type: "observation", status: "healthy", phase: "post_recovery", started_at: ago(55) })];
    expect(completionGaps(recovered, p)[0]).toContain("postmortem after the latest incident and recovery");
    const [remaining, sequence] = completionGaps([...recovered, r(40, { type: "postmortem" })], p);
    expect(remaining).toEqual([]);
    expect(sequence.map((entry) => entry.type)).toEqual(["release", "incident", "recovery", "observation", "postmortem"]);
  });

  it("orders tied releases by numeric run, attempt and event independent of receipt order", () => {
    const observed_at = ago(1);
    const event = (release_id: string, release_attempt: number, status: string) =>
      ({ type: "release", release_id, release_attempt, status, observed_at });
    const events = [event("10", 2, "succeeded"), event("10", 2, "started"), event("10", 1, "failed"), event("9", 3, "failed")];
    expect(deriveDeliveryStatus(events)).toBe("post_release_monitoring");
    expect(deriveDeliveryStatus(events.reverse())).toBe("post_release_monitoring");
    expect(completionGaps(events, plan("github-actions"))[0]).not.toContain("matching release started receipt");
  });

  it.each(["success", "failure"])("records both events of a same-second %s and reads them back", conclusion => {
    const headSha = git("rev-parse", "HEAD"), at = ago(1);
    seed("github-actions", headSha);
    const action = { attempt: 1, conclusion, createdAt: at, databaseId: 7, headSha, status: "completed", updatedAt: at, url: "u", workflowName: "deploy" };
    writeFileSync(join(root, "runs.json"), JSON.stringify([action]));
    writeFileSync(join(root, "run.json"), JSON.stringify(action));
    expect(run("due", "--auto")).toBe(0);
    const [row] = readLedger(ledger);
    const success = conclusion === "success";
    expect(row.status).toBe(success ? "post_release_monitoring" : "recovering");
    const receipts = row.delivery.receipts.map((e: any) => JSON.parse(readFileSync(join(root, e.path), "utf8")));
    expect(receipts.map((r: any) => r.status)).toEqual(["started", success ? "succeeded" : "failed"]);
    expect(run("record", URL, join(root, row.delivery.receipts[0].path))).toBe(0);
    if (success) expect(completionGaps(receipts.reverse(), plan("github-actions"))[0]).toEqual(["latest post-release observation is not healthy"]);
    expect(run("record", URL, receipt("duplicate.json", { ...receipts[0], observed_at: ago(2) }))).toBe(1);
  });

  it("auto-records a release without fetching when the commits are already local", () => {
    const merge = git("rev-parse", "HEAD~1");
    const release = git("rev-parse", "HEAD");
    seed("github-actions", merge);
    const at = new Date(Date.now() - 60_000).toISOString();
    const done = new Date().toISOString();
    writeFileSync(join(root, "runs.json"), JSON.stringify([{ attempt: 1, conclusion: "success", createdAt: at, databaseId: 7, headSha: release, status: "completed", updatedAt: done, url: "u" }]));
    writeFileSync(join(root, "run.json"), JSON.stringify({ attempt: 1, conclusion: "success", databaseId: 7, headSha: release, status: "completed", url: "u/attempts/1", workflowName: "deploy" }));
    expect(run("due", "--auto")).toBe(0);
    expect(readLedger(ledger)[0].status).toBe("post_release_monitoring");
  });

  for (const conclusion of ["cancelled", "skipped"]) for (const started of [false, true]) {
    it("follows a replacement release after " + conclusion + ", prior start: " + started, () => {
      const merge = git("rev-parse", "HEAD~1"), headSha = git("rev-parse", "HEAD");
      seed("github-actions", merge);
      const first = { attempt: 1, databaseId: 7, headSha, createdAt: ago(12), url: "u", workflowName: "deploy" };
      const list = (...runs: Record<string, any>[]) => {
        writeFileSync(join(root, "runs.json"), JSON.stringify(runs));
        for (const r of runs) writeFileSync(join(root, "run-" + r.databaseId + "-" + r.attempt + ".json"),
          JSON.stringify({ ...r, url: r.url + "/attempts/" + r.attempt }));
      };
      if (started) {
        list({ ...first, status: "in_progress" });
        expect(run("due", "--auto")).toBe(0);
        expect(readLedger(ledger)[0].status).toBe("release_in_progress");
      }
      const cancelled = { ...first, status: "completed", conclusion, updatedAt: ago(10) };
      list(cancelled);
      expect(run("due", "--auto")).toBe(0);
      expect(readLedger(ledger)[0].status).toBe(started ? "release_in_progress" : "merged_waiting_release");
      expect(deliveryTargets(readLedger(ledger))).toHaveLength(1);
      const replacement = { ...first, databaseId: 8, createdAt: ago(9), status: "completed", conclusion: "success", updatedAt: ago(8) };
      list(replacement, cancelled);
      expect(run("due", "--auto")).toBe(0);
      const actual = readLedger(ledger)[0];
      expect(actual.status).toBe("post_release_monitoring");
      expect(actual.delivery.receipts.map((r: any) => r.release_id + ":" + r.status)).toEqual([
        ...(started ? ["7:started"] : []), "8:started", "8:succeeded",
      ]);
    });
  }

  it("follows a rerun of the same workflow ID only after verifying the old attempt was cancelled", () => {
    const merge = git("rev-parse", "HEAD~1"), headSha = git("rev-parse", "HEAD");
    seed("github-actions", merge);
    const first = { attempt: 1, databaseId: 7, headSha, createdAt: ago(12), url: "u", workflowName: "deploy", status: "in_progress" };
    writeFileSync(join(root, "runs.json"), JSON.stringify([first]));
    writeFileSync(join(root, "run-7-1.json"), JSON.stringify({ ...first, url: "u/attempts/1" }));
    expect(run("due", "--auto")).toBe(0);
    const retry = { ...first, attempt: 2, status: "completed", conclusion: "success", startedAt: ago(6), updatedAt: ago(5) };
    writeFileSync(join(root, "runs.json"), JSON.stringify([retry]));
    writeFileSync(join(root, "run-7-2.json"), JSON.stringify({ ...retry, url: "u/attempts/2" }));
    expect(run("due", "--auto")).toBe(0);
    expect(readLedger(ledger)[0].status).toBe("release_in_progress");
    writeFileSync(join(root, "run-7-1.json"), JSON.stringify({ ...first, status: "completed", conclusion: "cancelled", url: "u/attempts/1" }));
    expect(run("due", "--auto")).toBe(0);
    const actual = readLedger(ledger)[0];
    expect(actual.status).toBe("post_release_monitoring");
    expect(actual.delivery.receipts.map((r: any) => r.release_attempt)).toEqual([1, 2, 2]);
  });

  it("removes only partial packs left by the current fetch attempt", () => {
    const pack = join(root, "repositories/example-org/x/.git/objects/pack");
    mkdirSync(pack, { recursive: true });
    const old = join(pack, "tmp_pack_old");
    const fresh = join(pack, "tmp_pack_new");
    const kept = join(pack, "pack-keep.pack");
    for (const f of [old, fresh, kept]) writeFileSync(f, "x");
    const since = Date.now();
    utimesSync(old, new Date(since - 60_000), new Date(since - 60_000));
    removePartialPacks(join(root, "repositories/example-org/x"), since);
    expect([existsSync(old), existsSync(fresh), existsSync(kept)]).toEqual([true, false, true]);
  });
});

it("replays frozen recovery offline and rejects altered sequence, digest or bytes", () => {
  seed("github-actions", A, "completed");
  const row = readLedger(ledger)[0];
  const release = { type: "release", release_id: "7", release_attempt: 1, release_identifier: "deploy", environment: "production",
    commit_sha: A, release_url: "test", evidence: ["test"] };
  const items = [
    { ...release, observed_at: ago(150), status: "started" }, { ...release, observed_at: ago(140), status: "succeeded" },
    { type: "incident", observed_at: ago(130), severity: "SEV2", impact: "test", signals: ["errors"], containment_actions: ["test"], suspected_release: true },
    { type: "recovery", observed_at: ago(100), started_at: ago(120), completed_at: ago(110), status: "succeeded", strategy: "rollback",
      actions: ["test"], verification: ["test"], evidence: ["test"] },
    { type: "observation", observed_at: ago(40), phase: "post_recovery", started_at: ago(90), ended_at: ago(50), log_source: "siem",
      status: "healthy", issues: [], signals: [{ name: "errors", source: "siem", healthy: true, evidence: "test" }] },
    { type: "postmortem", observed_at: ago(30), path_or_url: "test", root_cause: "test", actions: ["test"] },
  ];
  const delivery_plan_sha256 = row.approval.delivery_plan_sha256;
  const entries = items.map((item, index) => {
    const path = receipt(`${index}.json`, { ...item, merge_sha: A });
    return { ...item, path, sha256: sha256(readFileSync(path)), recorded_at: ago(20), delivery_plan_sha256 };
  });
  const sequence = items.slice(1).map((item) => ({ type: item.type, observed_at: item.observed_at, status: item.status ?? null }));
  const payload = { sequence, merge_sha: A, delivery_plan_sha256, receipt_sha256: entries.map((entry) => entry.sha256) };
  const digest = sha256(stableStringify(payload));
  Object.assign(row.delivery, { completed_at: ago(10), receipts: entries, completion_sequence: sequence, completion_sha256: digest });
  const check = () => summarize([row], null, null, { root })["DELIVERY-RECOVERY"].receipts_revalidated;
  expect(check()).toBe(true);
  row.delivery.completion_sequence = [];
  expect(check()).toBe(false);
  row.delivery.completion_sequence = sequence;
  row.delivery.completion_sha256 = sha256("changed");
  expect(check()).toBe(false);
  row.delivery.completion_sha256 = digest;
  writeFileSync(entries[0].path, "{}");
  expect(check()).toBe(false);
});

it.each(["merged_waiting_release", "delivery_abandoned"])("reconciles a late success from %s, then holds only the inaccessible observation", (status) => {
  const merge = git("rev-parse", "HEAD~1"), headSha = git("rev-parse", "HEAD");
  seed("github-actions", merge, status, 9 * 1440);
  expect(deliveryTargets(readLedger(ledger))).toEqual([]);
  const r = { attempt: 1, databaseId: 7, headSha, createdAt: ago(4000), updatedAt: ago(3900),
    url: "u", workflowName: "deploy", status: "completed", conclusion: "success" };
  writeFileSync(join(root, "runs.json"), JSON.stringify([r]));
  writeFileSync(join(root, "run.json"), JSON.stringify({ ...r, url: "u/attempts/1" }));
  expect(run("due", "--auto")).toBe(0);
  const [result] = readLedger(ledger);
  expect(result.status).toBe("post_release_monitoring");
  expect(result.delivery.receipts.map((e: any) => e.status)).toEqual(["started", "succeeded"]);
  expect(result.delivery.investigation).toBe("read access required for monitoring: siem");
  const jobs = deliveryTargets([result]);
  expect(jobs).toHaveLength(0);
  // Rows written by the previous version carry only the ordinary investigation reason.
  result.delivery.investigation = "post_release_monitoring";
  expect(deliveryTargets([result])).toEqual([]);
  expect(deliveryTargets([{ ...result, status: "recovering" }])).toHaveLength(1);
  expect(deliveryTargets([{ ...result, delivery: { ...result.delivery, receipts: result.delivery.receipts.slice(1) } }])).toHaveLength(1);
  expect(run("due", "--auto")).toBe(0);
  expect(deliveryTargets(readLedger(ledger))).toEqual(jobs);
  expect(run("record", URL, receipt("obs.json", { type: "observation", merge_sha: merge, observed_at: ago(50),
    phase: "post_release", status: "healthy", started_at: ago(95), ended_at: ago(55), log_source: "siem", issues: [],
    signals: [{ name: "errors", source: "siem", healthy: true, evidence: "flat" }] }))).toBe(0);
  expect(run("due", "--auto")).toBe(0);
  expect(readLedger(ledger)[0].status).toBe("completed");
  expect(deliveryTargets(readLedger(ledger))).toEqual([]);
});

it("records a pinned success missing from the list with the original attempt URL", () => {
  const headSha = git("rev-parse", "HEAD");
  seed("github-actions", headSha);
  const r = { attempt: 2, databaseId: 7, headSha, createdAt: ago(120), startedAt: ago(90), url: "u", workflowName: "deploy", status: "in_progress" };
  writeFileSync(join(root, "runs.json"), JSON.stringify([r]));
  writeFileSync(join(root, "run.json"), JSON.stringify({ ...r, url: "u/attempts/2" }));
  expect(run("due", "--auto")).toBe(0);
  writeFileSync(join(root, "runs.json"), "[]");
  writeFileSync(join(root, "run.json"), JSON.stringify({ ...r, url: "u/attempts/2", status: "completed", conclusion: "success", updatedAt: ago(80) }));
  expect(run("due", "--auto")).toBe(0);
  const row = readLedger(ledger)[0];
  expect(row.status).toBe("post_release_monitoring");
  expect(row.delivery.receipts.map((e: any) => e.release_attempt)).toEqual([2, 2]);
});

it("does not dispatch a fresh cancellation or invent a failed receipt", () => {
  const headSha = git("rev-parse", "HEAD");
  seed("github-actions", headSha);
  writeFileSync(join(root, "runs.json"), JSON.stringify([{ attempt: 1, databaseId: 7, headSha, createdAt: ago(5),
    updatedAt: ago(1), status: "completed", conclusion: "cancelled" }]));
  expect(run("due", "--auto")).toBe(0);
  expect(deliveryTargets(readLedger(ledger))).toEqual([]);
  expect(readLedger(ledger)[0].delivery.receipts ?? []).toEqual([]);
});

it("uses the normal start budget, a single delivery slot and slow unchanged retries", () => {
  seed("github-actions", A, "recovering");
  expect(run("due", "--auto")).toBe(0);
  const [r] = readLedger(ledger);
  const jobs = deliveryTargets([r, { ...r, url: URL + "2" }]);
  expect(jobs.length).toBe(2);
  const review = { url: "pr", priority: 50, scope: "team", head: A, updated: "" };
  expect(queuePlan({}, jobs, 0, () => false, 100, 100, () => 0).start).toEqual([]);
  const first = queuePlan({}, [...jobs, review], 0, () => false, 100, 100);
  expect(first.start.map(j => j.url)).toEqual(["pr", URL]);
  const job = first.start[1]!;
  job.exit_code = 0;
  const settled = queuePlan(first.queue, jobs, 1, () => false);
  expect(settled.start.map(j => j.url)).toEqual([URL + "2"]);
  expect(settled.queue[URL].state).toBe("waiting");
  let q = settled.queue;
  let now = 1;
  for (const days of [7, 14, 28, 28]) {
    now += days * 86400000;
    expect(Date.parse(q[URL].next_at!)).toBe(now);
    const retry = queuePlan(q, [jobs[0]!], now, () => false);
    expect(retry.start).toHaveLength(1);
    retry.start[0]!.exit_code = 0;
    q = queuePlan(retry.queue, [jobs[0]!], ++now, () => false).queue;
  }
  const changed = queuePlan(q, [{ ...jobs[0]!, updated: "changed" }], now + 1, () => false);
  expect(changed.start[0]?.delivery_rechecks).toBeUndefined();
  expect(deliveryArgs(["claude", "-p", "x"], URL)).toContain("Bash(gh pr merge:*)");
});

describe("background recovery handoff", () => {
  const dispatch = (url: string, ...extra: string[]) => run("dispatch", url, "--reason-code", "production-action", ...extra);
  const second = URL.replace("/1", "/2");
  function failedRelease() {
    seed("github-actions", A);
    const [first] = readLedger(ledger);
    writeLedger(ledger, [first, { ...first, url: second, pr_number: 2 }]);
    writeFileSync(join(root, "run.json"), JSON.stringify({ attempt: 1, databaseId: 7, headSha: B,
      workflowName: "deploy", status: "completed", conclusion: "failure", url: "u" }));
    for (const url of [URL, second]) {
      const release = { url, type: "release", merge_sha: A, release_id: "7", release_attempt: 1, release_identifier: "deploy",
        environment: "production", commit_sha: B, release_url: "u", evidence: ["run"] };
      expect(run("record", url, receipt(url.slice(-1) + ".json", { ...release, status: "failed", observed_at: ago(60) }))).toBe(0);
    }
  }

  it("groups local dispatches across old rows, retries and a new process without GitHub writes", () => {
    failedRelease();
    expect(productionActions(readLedger(ledger))).toEqual([]);
    const spy = spyOn(util, "exec");
    expect(dispatch(URL)).toBe(0);
    expect(lastJson().detail.recovery.procedure).toEqual(["revert"]);
    expect(readLedger(ledger)[0].delivery.dispatches).toBeUndefined();
    for (const url of [URL, URL, second]) expect(dispatch(url, "--execute")).toBe(0);
    expect(spy).not.toHaveBeenCalled();
    const rows = readLedger(ledger);
    expect(rows.map(r => r.delivery.dispatches.length)).toEqual([1, 1]);
    const actions = productionActions(rows);
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ reason: "本番の操作が要る", members: [URL, second] });
    const summary = productionSummary(actions[0]!);
    for (const text of [URL, second, B, "7/1", "failed", "rollback", "revert", "check", "irreversible-data-loss"])
      expect(summary).toContain(text);
    const doctor = owedLedger(rows);
    expect(doctor.size).toBe(1);
    expect(doctor.get(URL)?.production_action).toEqual(actions[0]);
    const resumed = execFileSync(process.execPath, ["-e",
      'import { productionActions } from "./deliveryctl.ts"; import { readLedger } from "./ledger.ts"; console.log(JSON.stringify(productionActions(readLedger(process.argv[1]))))',
      ledger], { cwd: import.meta.dir, env: { ...process.env, REVIEW_ORG: "example-org" }, encoding: "utf8" });
    expect(JSON.parse(resumed)).toEqual(actions);
    const prompt = deliveryArgs(["claude", "-p", "x"], URL, [URL, second])?.join(" ");
    expect(prompt).toContain("dispatch <PR_URL> --reason-code production-action --execute");
    expect(prompt).toContain("Never file an Issue for an operator action");
  });

  it("leaves human-only dispatches separate and drops members as their successors succeed", () => {
    failedRelease();
    const rows = readLedger(ledger);
    const human = { reason_code: "irreversible-data-loss", delivered: true, dispatch_sha256: "old" };
    rows[0].delivery.dispatches = [human];
    writeLedger(ledger, rows);
    expect(productionActions(readLedger(ledger))).toEqual([]);
    expect(dispatch(URL, "--reviewer", "alice", "--execute")).toBe(1);
    for (const url of [URL, second]) expect(dispatch(url, "--execute")).toBe(0);
    const active = readLedger(ledger);
    expect(active[0].delivery.dispatches[0]).toEqual(human);
    for (const row of active) {
      row.status = "post_release_monitoring";
      row.delivery.receipts.push({ type: "release", status: "succeeded", observed_at: ago(10), release_id: "8", release_attempt: 1 });
      expect(productionActions(active).flatMap(a => a.members)).toEqual(row === active[0] ? [second] : []);
    }
    expect(owedLedger(active).size).toBe(0);
  });

  it("requires current evidence and rejects stale or unbound recovery plans", () => {
    failedRelease();
    const rows = readLedger(ledger);
    rows[0].status = "recovered_monitoring";
    rows[1].approval.delivery_plan.recovery.procedure = ["changed"];
    writeLedger(ledger, rows);
    for (const url of [URL, second]) expect(dispatch(url, "--execute")).toBe(1);
    expect(productionActions(readLedger(ledger))).toEqual([]);
  });

  it("hands off an incident without a release and stops on recorded recovery", () => {
    seed("github-actions", A);
    const incident = { type: "incident", impact: "degradation", severity: "SEV2", suspected_release: true,
      merge_sha: A, signals: ["errors"], containment_actions: ["paused"] };
    expect(run("record", URL, receipt("impact.json", { ...incident, observed_at: ago(90) }))).toBe(0);
    expect(dispatch(URL, "--execute")).toBe(0);
    expect(productionSummary(productionActions(readLedger(ledger))[0]!)).toContain("SEV2");
    expect(run("record", URL, receipt("recovered.json", { type: "recovery", status: "succeeded", merge_sha: A,
      strategy: "rollback", started_at: ago(80), completed_at: ago(70), observed_at: ago(65),
      actions: ["rollback"], evidence: ["revision"], verification: ["healthy"] }))).toBe(0);
    expect(dispatch(URL, "--execute")).toBe(1);
    expect(productionActions(readLedger(ledger))).toEqual([]);
    expect(run("record", URL, receipt("new.json", { ...incident, observed_at: ago(30) }))).toBe(0);
    expect(dispatch(URL, "--execute")).toBe(0);
    expect(readLedger(ledger)[0].delivery.dispatches).toHaveLength(2);
    expect(productionActions(readLedger(ledger))).toHaveLength(1);
  });

  it.each(["external", "overdue", "missing"])("keeps the %s release handoff local until a successful receipt", kind => {
    const merge = git("rev-parse", "HEAD~1"), head = git("rev-parse", "HEAD");
    seed("github-actions", merge, "merged_waiting_release", kind === "external" ? 60 : 8 * 1440);
    const [row] = readLedger(ledger);
    if (kind === "external") row.approval.delivery_plan.release.mode = "external";
    if (kind === "missing") row.delivery.missing_workflow = "deploy";
    row.approval.delivery_plan_sha256 = deliveryPlanDigest(row.approval.delivery_plan);
    writeLedger(ledger, [row]);
    const spy = spyOn(util, "exec");
    expect(dispatch(URL)).toBe(0);
    expect(productionActions(readLedger(ledger))).toEqual([]);
    expect(dispatch(URL, "--execute")).toBe(0);
    expect(dispatch(URL, "--execute")).toBe(0);
    const rows = readLedger(ledger);
    expect(rows[0].delivery.dispatches).toHaveLength(1);
    const actions = productionActions(rows);
    expect(actions).toHaveLength(1);
    expect(owedLedger(rows).get(URL)?.production_action).toEqual(actions[0]);
    const summary = productionSummary(actions[0]!);
    for (const text of [merge, kind === "external" ? "外部リリース" : "7 days", "revert", "check"]) expect(summary).toContain(text);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
    rows[0].status = "release_in_progress";
    rows[0].delivery.receipts = [{ type: "release", status: "started", release_id: "8", observed_at: ago(6) }];
    expect(productionSummary(productionActions(rows)[0]!)).toContain("started");
    rows[0].delivery.plan_correction = { effective_delivery_plan_sha256: "other" };
    expect(productionActions(rows)).toEqual([]);
    writeFileSync(join(root, "run.json"), JSON.stringify({ attempt: 1, databaseId: 8, headSha: head,
      workflowName: "deploy", status: "completed", conclusion: "success", url: "u" }));
    expect(run("record", URL, receipt("success.json", { type: "release", status: "succeeded", observed_at: ago(5),
      merge_sha: merge, release_id: "8", release_attempt: 1, release_identifier: "deploy", environment: "production",
      commit_sha: head, release_url: "u", evidence: ["release"] }))).toBe(0);
    const finished = readLedger(ledger);
    expect(finished[0].delivery.dispatches).toHaveLength(1);
    expect(productionActions(finished)).toEqual([]);
    expect(owedLedger(finished).get(URL)?.production_action).toBeUndefined();
    expect(dispatch(URL)).toBe(1);
    finished[0].status = "merged_waiting_release";
    expect(productionActions(finished)).toEqual([]);
  });

  it("does not turn a premature timeout claim or exempt delivery into a production request", () => {
    for (const mode of ["github-actions", "not_applicable"] as const) {
      seed(mode, A, "merged_waiting_release", mode === "github-actions" ? 15 : 8 * 1440);
      const [r] = readLedger(ledger);
      r.delivery.investigation = "no successful release receipt within 7 days";
      writeLedger(ledger, [r]);
      expect(dispatch(URL, "--execute")).toBe(1);
      expect(productionActions(readLedger(ledger))).toEqual([]);
    }
  });

  it("distinguishes successive cancelled attempts from an ordinary pending release", () => {
    seed("github-actions", A);
    expect(dispatch(URL)).toBe(1);
    for (const attempt of [1, 1, 2]) {
      const rows = readLedger(ledger);
      rows[0].delivery.investigation = "no successor after cancelled run 77/" + attempt;
      writeLedger(ledger, rows);
      expect(dispatch(URL, "--execute")).toBe(0);
    }
    expect(readLedger(ledger)[0].delivery.dispatches).toHaveLength(2);
    const rows = readLedger(ledger);
    expect(productionActions(rows)).toHaveLength(1);
    delete rows[0].delivery.investigation;
    rows[0].status = "release_in_progress";
    rows[0].delivery.receipts = [{ type: "release", status: "started", observed_at: ago(4), release_id: "78", release_attempt: 1 }];
    expect(productionActions(rows)[0]?.details[0]?.detail).toMatchObject({ release_id: "77", attempt: 2, latest: { status: "started" } });
    rows[0].delivery.plan_correction = { effective_delivery_plan_sha256: "different" };
    expect(productionActions(rows)).toEqual([]);
    delete rows[0].delivery.plan_correction;
    const legacy = rows[0].delivery.dispatches.at(-1).detail;
    delete legacy.plan_sha256;
    delete legacy.release_mode;
    expect(productionActions(rows)).toHaveLength(1);
    const recovered = structuredClone(rows);
    recovered[0].delivery.receipts.push({ type: "recovery", status: "succeeded", observed_at: ago(2) });
    expect(productionActions(recovered)).toEqual([]);
    rows[0].delivery.receipts.push({ type: "release", status: "succeeded", observed_at: ago(2), release_id: "78", release_attempt: 1 });
    expect(productionActions(rows)).toEqual([]);
  });
});

it("reconciles a subsequent green workflow before dispatch, keeping the previous failure and recovery gates", () => {
  const headSha = git("rev-parse", "HEAD");
  seed("github-actions", headSha);
  const first = { attempt: 1, databaseId: 7, headSha, createdAt: ago(90), updatedAt: ago(80),
    workflowName: "deploy", status: "completed", conclusion: "failure", url: "u" };
  const next = { ...first, databaseId: 8, createdAt: ago(50), updatedAt: ago(40), conclusion: "success", url: "v" };
  writeFileSync(join(root, "runs.json"), JSON.stringify([next, first]));
  for (const r of [first, next])
    writeFileSync(join(root, "run-" + r.databaseId + "-1.json"), JSON.stringify({ ...r, url: r.url + "/attempts/1" }));
  expect(run("due", "--auto")).toBe(0);
  const [r] = readLedger(ledger);
  expect(r.delivery.receipts.map((e: any) => e.status)).toEqual(["started", "failed", "started", "succeeded"]);
  expect(run("dispatch", URL, "--reason-code", "production-action", "--execute")).toBe(1);
  expect(out.at(-1)).toContain("no current production action");
  expect(r.delivery.recovery_candidate).toMatchObject({ release_id: "8", release_attempt: 1, sha256: r.delivery.receipts[3].sha256 });
  expect(deliveryTargets([r])).toHaveLength(1);
  expect(run("complete", URL)).toBe(2);
  expect(lastJson().missing).toContain("incident impact and containment receipt");
});

it("retains the original backlog across a successor window and repairs false flags before the next check", () => {
  const headSha = git("rev-parse", "HEAD");
  seed("github-actions", headSha);
  const urls = [URL, URL.replace("pull/1", "pull/2")];
  const [seeded] = readLedger(ledger);
  writeLedger(ledger, urls.map((url, i) => ({ ...seeded, url, pr_number: i + 1 })));
  const first = { attempt: 1, databaseId: 7, headSha, createdAt: ago(90), updatedAt: ago(80),
    workflowName: "deploy", status: "completed", conclusion: "failure", url: "u" };
  writeFileSync(join(root, "run-7-1.json"), JSON.stringify(first));
  for (const url of urls) {
    const rel = { url, type: "release", merge_sha: headSha, release_id: "7", release_attempt: 1, release_identifier: "deploy",
      environment: "production", commit_sha: headSha, release_url: "u", evidence: ["run"] };
    for (const status of ["started", "failed"]) {
      const at = status === "started" ? first.createdAt : first.updatedAt;
      expect(run("record", url, receipt(url.slice(-1) + status + ".json", { ...rel, observed_at: at, status }))).toBe(0);
    }
  }
  // Keep the mock near real time. nowMicros is monotone across the entire process.
  const installed = Date.now() + 10;
  setSystemTime(new Date(installed));
  const next = { ...first, databaseId: 8, createdAt: ago(40), updatedAt: new Date(installed - 30 * 60_000 + 50).toISOString(), conclusion: "success", url: "v" };
  writeFileSync(join(root, "runs.json"), JSON.stringify([next]));
  writeFileSync(join(root, "run-8-1.json"), JSON.stringify(next));
  expect(run("due", "--auto")).toBe(0);
  const during = readLedger(ledger);
  for (const row of during) {
    expect(row.status).toBe("post_release_monitoring");
    expect(row.delivery.backlog).toBe(true);
    expect(row.delivery.investigation).toBeUndefined();
    expect(Date.parse(row.delivery.next_check_at)).toBe(installed + 50);
  }
  expect(deliveryTargets(during)).toEqual([]);
  setSystemTime(new Date(installed + 51));
  expect(run("due", "--auto")).toBe(0);
  const after = readLedger(ledger);
  const grouped = deliveryTargets(after);
  expect(grouped).toHaveLength(1);
  expect(grouped[0]).toMatchObject({ scope: "delivery-backlog", members: urls, priority: 1100 });
  for (const row of after) {
    expect(Date.parse(row.delivery.next_check_at)).toBeGreaterThan(Date.now());
    row.delivery.backlog = false;
  }
  writeLedger(ledger, after);
  expect(deliveryTargets(after, installed)).toEqual(grouped);
  expect(backlogHeld([{ kind: "delivery", event: "start", at: ago(1), url: URL }], Date.now(), grouped)).toBe(true);
  expect(run("due", "--auto")).toBe(0);
  expect(readLedger(ledger).map(row => row.delivery.backlog)).toEqual([true, true]);
  expect(deliveryTargets(readLedger(ledger))).toEqual(grouped);
  // A genuine post-rollout failure is new work.
  expect(deliveryTargets(after, installed - 120_000).map(j => j.scope)).toEqual(["delivery", "delivery"]);
});

it("spreads historical work over passes without starving later rows", () => {
  seed("github-actions", A, "delivery_abandoned", 12 * 1440);
  const [r] = readLedger(ledger);
  writeLedger(ledger, [1, 2, 3].map(n => ({ ...r, url: URL + n, pr_number: 10 + n })));
  writeFileSync(join(root, "runs.json"), "[]");
  expect(run("due", "--auto")).toBe(0);
  expect(deliveryTargets(readLedger(ledger))).toHaveLength(2);
  expect(run("due", "--auto")).toBe(0);
  expect(deliveryTargets(readLedger(ledger))).toHaveLength(3);
});

it("waits for the SIEM window, dispatches once, then completes from observation without another run", () => {
  const headSha = git("rev-parse", "HEAD");
  seed("github-actions", headSha);
  const r = { attempt: 1, databaseId: 7, headSha, createdAt: ago(45), updatedAt: ago(35),
    url: "u", workflowName: "deploy", status: "completed", conclusion: "success" };
  writeFileSync(join(root, "runs.json"), JSON.stringify([r]));
  writeFileSync(join(root, "run.json"), JSON.stringify({ ...r, url: "u/attempts/1" }));
  const end = Date.parse(r.updatedAt) + 30 * 60_000;
  const jobs = () => deliveryTargets(readLedger(ledger));
  for (const at of [end - 20 * 60_000, end - 1]) {
    setSystemTime(new Date(at));
    expect(run("due", "--auto")).toBe(0);
    expect(readLedger(ledger)[0].delivery.next_check_at).toBe(new Date(end).toISOString());
    expect(jobs()).toEqual([]);
  }
  setSystemTime(new Date(end + 2000));
  expect(run("due", "--auto")).toBe(0);
  expect(jobs()).toEqual([]);
  mkdirSync(join(root, "config"));
  const config = join(root, "config/config.toml");
  writeFileSync(config, 'delivery_observation_readers."other/repo".siem = "dashboard"');
  expect(jobs()).toEqual([]);
  writeFileSync(config, 'delivery_observation_readers."example-org/x".siem = "dashboard"');
  expect(run("due", "--auto")).toBe(0);
  expect(readLedger(ledger)[0].delivery.investigation).toBe("post_release_monitoring");
  const first = queuePlan({}, jobs(), Date.now(), () => false);
  expect(first.start).toHaveLength(1);
  first.start[0].exit_code = 0;
  expect(run("due", "--auto")).toBe(0);
  expect(queuePlan(first.queue, jobs(), Date.now(), () => false).start).toHaveLength(0);
  expect(run("record", URL, receipt("obs.json", { type: "observation", merge_sha: headSha, observed_at: ago(0),
    phase: "post_release", status: "healthy", started_at: r.updatedAt, ended_at: new Date(end + 1000).toISOString(), log_source: "siem", issues: [],
    signals: [{ name: "errors", source: "siem", healthy: true, evidence: "flat" }] }))).toBe(0);
  expect(run("due", "--auto")).toBe(0);
  expect(readLedger(ledger)[0].status).toBe("completed");
  expect(jobs()).toEqual([]);
});

it("hands off external releases immediately and direct checks without waiting for a log window", () => {
  for (const external of [true, false]) {
    seed("github-actions", A, external ? "merged_waiting_release" : "post_release_monitoring", 5);
    const [r] = readLedger(ledger);
    if (external) r.approval.delivery_plan.release.mode = "external";
    else {
      r.approval.delivery_plan.monitoring.signals[0].source = "direct";
      r.delivery.receipts = [{ type: "release", status: "succeeded", observed_at: ago(1) }];
    }
    r.approval.delivery_plan_sha256 = deliveryPlanDigest(r.approval.delivery_plan);
    writeLedger(ledger, [r]);
    expect(run("due", "--auto")).toBe(0);
    expect(deliveryTargets(readLedger(ledger))).toHaveLength(1);
  }
});

it("accounts for backlog starts across restarts and lets fresh releases go first", () => {
  const now = Date.now();
  const start = (hours: number) => ({ kind: "delivery", event: "start" as const, url: URL,
    at: new Date(now - hours * 3600_000).toISOString(), delivery_backlog: true });
  expect(backlogHeld([{ ...start(1), delivery_backlog: undefined }, { ...start(2), event: "exit" }], now)).toBe(false);
  expect(backlogHeld([start(3)], now)).toBe(true);
  expect(backlogHeld([start(4)], now)).toBe(false);
  expect(backlogHeld([4, 5, 6, 7, 8, 23].map(start), now)).toBe(true);
  expect(backlogHeld([4, 5, 6, 7, 8, 24].map(start), now)).toBe(false);
  seed("github-actions", A, "recovering");
  const [r] = readLedger(ledger);
  const row = (n: number, status: string, backlog: boolean, d = {}) => ({ ...r, status, url: URL + n,
    delivery: { ...r.delivery, investigation: status, backlog, ...d } });
  const candidate = { release_id: "8", release_attempt: 1, release_identifier: "deploy" };
  const jobs = deliveryTargets([row(1, "delivery_abandoned", true), row(2, "post_release_monitoring", true),
    row(3, "recovering", true, { recovery_candidate: candidate }), row(4, "recovering", true, { recovery_candidate: candidate }),
    row(5, "post_release_monitoring", false)]);
  expect(jobs).toHaveLength(4);
  expect(jobs.sort((a,b) => a.priority - b.priority).map(j => j.members)).toEqual([[URL + 5], [URL + 3, URL + 4], [URL + 2], [URL + 1]]);
  expect(queuePlan({}, jobs, now, () => false).start[0].url).toBe(URL + 5);
});

it("bounds a repository outage to one fetch per pass and hands off a repeated timeout after reload", () => {
  seed("github-actions", A);
  const [first] = readLedger(ledger);
  const many = Array.from({ length: 6 }, (_, i) => ({ ...first, url: URL.replace("pull/1", "pull/" + (i + 1)), pr_number: i + 1 }));
  seed("not_applicable", B);
  const [docs] = readLedger(ledger);
  writeLedger(ledger, [...many, { ...docs, repository: "example-org/y", url: URL.replace("/x/", "/y/") }]);
  writeFileSync(join(root, "runs.json"), JSON.stringify([{ headSha: B, createdAt: ago(30), attempt: 1, databaseId: 8 }]));
  const exec = util.exec;
  let fetches = 0;
  spyOn(util, "exec").mockImplementation((cmd, opts) => {
    if (cmd[0] !== "git" || !cmd.includes("fetch")) return exec(cmd, opts);
    fetches++;
    return { code: 1, stdout: "", stderr: "", timedOut: true };
  });
  for (let i = 1; i <= 3; i++) {
    expect(run("due", "--auto")).toBe(0);
    expect(run("due", "--auto")).toBe(0);
    expect(fetches).toBe(i);
    const rows = readLedger(ledger);
    expect(rows.find((r) => r.repository === "example-org/y")?.status).toBe("completed");
    expect(deliveryTargets(rows)).toHaveLength(i === 3 ? 1 : 0);
    rows[0]!.delivery.next_check_at = ago(1);
    writeLedger(ledger, rows);
    updateMap(join(root, "delivery_fetch_pauses"), (m) => { m["example-org/x"].until = 0; return m; });
  }
  writeFileSync(join(root, "runs.json"), "[]");
  expect(run("due", "--auto")).toBe(0);
  expect(deliveryTargets(readLedger(ledger))).toEqual([]);
});

describe("deploy_not_started evidence", () => {
  const workflow = (deploy = "environment: production") => `
name: deploy
on: push
jobs:
  build: { runs-on: ubuntu-latest, steps: [] }
  ship:
    name: Ship
    needs: build
    ${deploy}
`;
  const job = (name: string, conclusion: string | null, status = "completed") => ({ name, status, conclusion });
  const skipped = [job("build", "failure"), job("Ship", "skipped")];
  let headSha: string;
  let calls: string;

  function github(jobs: object[] | null, source: string | null = workflow(), over: object = {}, total = jobs?.length) {
    const put = (name: string, value: unknown) => writeFileSync(join(root, name), typeof value === "string" ? value : JSON.stringify(value));
    const failed = { attempt: 2, databaseId: 7, headSha, createdAt: ago(60), startedAt: ago(50), updatedAt: ago(40),
      url: "u", workflowName: "deploy", status: "completed", conclusion: "failure" };
    put("runs.json", [failed]);
    put("run.json", { ...failed, url: "u/attempts/2" });
    put("attempt.json", { head_sha: headSha, event: "push", path: ".github/workflows/deploy.yml", ...over });
    if (source !== null) put("workflow.yml", source);
    if (jobs) put("jobs.json", { total_count: total, jobs });
    put("gh", `#!/bin/sh
echo "$*" >> "${calls}"
case "$1 $2" in
"run view") cat "${root}/run.json";;
"run list") cat "${root}/runs.json";;
"api repos/example-org/x/actions/runs/7/attempts/2") cat "${root}/attempt.json";;
"api repos/example-org/x/actions/runs/7/attempts/2/jobs?per_page=100") cat "${root}/jobs.json";;
"api repos/example-org/x/contents/.github/workflows/deploy.yml?ref=${headSha}") cat "${root}/workflow.yml";;
*) exit 1;;
esac
`);
  }
  const claim = (over: object = {}) => receipt("claim.json", { type: "release", merge_sha: headSha, observed_at: ago(40),
    status: "failed", release_id: "7", release_attempt: 2, release_identifier: "deploy", environment: "production",
    commit_sha: headSha, release_url: "u/attempts/2", evidence: ["run"], deploy_not_started: true, ...over });
  /** Reconciles the failed run and returns the receipt it recorded. */
  function reconciled() {
    expect(run("due", "--auto")).toBe(0);
    const [row] = readLedger(ledger);
    expect(row.status).toBe("recovering");
    expect(row.delivery.receipts.map((e: any) => e.status)).toEqual(["started", "failed"]);
    return JSON.parse(readFileSync(join(root, row.delivery.receipts[1].path), "utf8"));
  }

  beforeEach(() => {
    headSha = git("rev-parse", "HEAD");
    calls = join(root, "calls");
    seed("github-actions", headSha);
  });

  it("records a failure whose deploy job never started, which alone does not relax the completion gate", () => {
    github(skipped);
    const failed = reconciled();
    expect(failed.deploy_not_started).toBe(true);
    expect(readFileSync(calls, "utf8").split("\n").filter(c => c.includes("/jobs?"))).toHaveLength(1);
    const { deploy_not_started: _, ...unproven } = failed;
    const p = plan("github-actions");
    expect(completionGaps([failed], p)[0]).toEqual(completionGaps([unproven], p)[0]);
  });

  describe("completion after a later success", () => {
    const rel = (min: number, id: string, status: string, over: object = {}) => ({ type: "release", release_id: id, release_attempt: 1,
      release_identifier: "deploy", environment: "production", commit_sha: A, observed_at: ago(min), status, ...over });
    const observed = (min: number, status = "healthy", phase = "post_release") =>
      ({ type: "observation", phase, status, observed_at: ago(min), started_at: ago(min + 5) });
    const failed = [rel(100, "7", "started"), rel(90, "7", "failed", { deploy_not_started: true })];
    const success = [rel(80, "8", "started"), rel(70, "8", "succeeded")];
    const gaps = (...receipts: object[]) => completionGaps(receipts, plan("github-actions"))[0];
    const incidentGap = "incident impact and containment receipt";
    const recoveryGap = "latest recovery after the latest adverse event is not succeeded";

    it("needs only the healthy post-release observation", () => {
      const [remaining, sequence] = completionGaps([...failed, ...success, observed(50)], plan("github-actions"));
      expect(remaining).toEqual([]);
      expect(sequence.map((r) => [r.type, r.release_id])).toEqual([["release", "8"], ["observation", undefined]]);
    });

    it.each([
      ["is missing", []],
      ["precedes the success", [observed(75)]],
      ["started before the success", [observed(68)]],
      ["is for the recovery phase", [observed(50, "healthy", "post_recovery")]],
    ] as [string, object[]][])("stays incomplete when the observation %s", (_name, observations) => {
      const missing = gaps(...failed, ...success, ...observations);
      expect(missing).toHaveLength(1);
      expect(missing[0]).toContain("post-release observation");
    });

    it.each([
      ["the failure has no evidence", [failed[0]!, rel(90, "7", "failed"), ...success, observed(50)]],
      ["another failure has no evidence", [...failed, rel(88, "6", "started"), rel(85, "6", "failed"), ...success, observed(50)]],
      ["no release succeeded later", [rel(120, "6", "started"), rel(110, "6", "succeeded"), ...failed, observed(50)]],
      ["a later observation is degraded", [...failed, ...success, observed(50, "degraded")]],
    ] as [string, object[]][])("keeps the strict path when %s", (_name, receipts) => {
      expect(gaps(...receipts)).toEqual(expect.arrayContaining([incidentGap, recoveryGap]));
    });

    it("keeps the strict path when an incident or a recovery is recorded", () => {
      const done = [...failed, ...success, observed(50)];
      expect(gaps(...done, { type: "incident", observed_at: ago(95) })).toEqual([recoveryGap]);
      for (const status of ["started", "succeeded"])
        expect(gaps(...done, { type: "recovery", status, observed_at: ago(75), completed_at: ago(76) })).toContain(incidentGap);
    });

    it("completes the recorded row through the command", () => {
      github(skipped);
      expect(run("record", URL, claim())).toBe(0);
      const later = { attempt: 1, databaseId: 8, headSha, url: "v", workflowName: "deploy", status: "completed", conclusion: "success" };
      // Each receipt is verified against its own run.
      const failure = { ...later, attempt: 2, databaseId: 7, url: "u/attempts/2", conclusion: "failure" };
      for (const r of [failure, later]) writeFileSync(join(root, `run-${r.databaseId}.json`), JSON.stringify(r));
      writeFileSync(join(root, "gh"), `#!/bin/sh\ncat "${root}/run-$3.json"\n`);
      const release = { type: "release", merge_sha: headSha, release_id: "8", release_attempt: 1, release_identifier: "deploy",
        environment: "production", commit_sha: headSha, release_url: "v", evidence: ["run"] };
      expect(run("record", URL, receipt("start.json", { ...release, status: "started", observed_at: ago(38) }))).toBe(0);
      expect(run("record", URL, receipt("success.json", { ...release, status: "succeeded", observed_at: ago(36) }))).toBe(0);
      expect(run("complete", URL)).toBe(2);
      expect(lastJson().missing).toEqual(["latest post-release observation is not healthy"]);
      expect(run("record", URL, receipt("healthy.json", { type: "observation", merge_sha: headSha, phase: "post_release", status: "healthy",
        observed_at: ago(2), started_at: ago(35), ended_at: ago(3), log_source: "direct", issues: [],
        checks: [{ name: "page", method: "http-get", target: "https://example.com", expected: "200", actual: "200", healthy: true }] }))).toBe(0);
      expect(run("complete", URL)).toBe(0);
      expect(readLedger(ledger)[0].status).toBe("completed");
    });
  });

  it("records the failure without a claim when the evidence request times out", () => {
    github(skipped);
    const exec = util.exec;
    let requests = 0;
    spyOn(util, "exec").mockImplementation((cmd, opts) => {
      if (!cmd.some(arg => arg.includes("/jobs?"))) return exec(cmd, opts);
      requests++;
      return { code: 1, stdout: "", stderr: "", timedOut: true };
    });
    expect(reconciled()).not.toHaveProperty("deploy_not_started");
    expect(requests).toBe(1);
  });

  const unproven: [string, () => void][] = [
    ["the deploy job failed after starting", () => github([job("build", "success"), job("Ship", "failure")])],
    ["the deploy job was cancelled", () => github([job("build", "success"), job("Ship", "cancelled")])],
    ["one matrix deploy job started", () => github([job("Ship (a)", "skipped"), job("Ship (b)", "failure")])],
    ["the job results are unavailable", () => github(null)],
    ["the job list is truncated", () => github(skipped, workflow(), {}, 101)],
    ["the workflow definition is unavailable", () => github(skipped, null)],
    ["the workflow definition is broken", () => github(skipped, "jobs: [")],
    ["no job declares the environment", () => github(skipped, workflow("environment: staging"))],
    ["the deploy job is missing from the run", () => github([job("build", "failure")])],
    ["the environment is an expression", () => github(skipped, workflow("environment: ${{ inputs.env }}"))],
    ["a reusable workflow that may deploy started", () => github([...skipped, job("other / run", "success")],
      workflow() + "  other: { uses: ./.github/workflows/other.yml }\n")],
    ["the event runs another workflow definition", () => github(skipped, workflow(), { event: "pull_request_target" })],
  ];
  it.each(unproven)("records no evidence and rejects the claim when %s", (_name, setup) => {
    setup();
    expect(run("record", URL, claim())).not.toBe(0);
    expect(out.at(-1)).toContain("deploy_not_started is not proven");
    expect(readLedger(ledger)[0].delivery.receipts ?? []).toEqual([]);
    expect(reconciled()).not.toHaveProperty("deploy_not_started");
  });

  it("accepts a proven claim once and keeps the recorded receipt valid without the job results", () => {
    github(skipped, workflow("environment: { name: Production }"));
    expect(run("record", URL, claim())).toBe(0);
    const before = readFileSync(calls, "utf8").split("\n").filter((l) => l.startsWith("api ")).length;
    expect(run("complete", URL)).toBe(2);
    expect(readFileSync(calls, "utf8").split("\n").filter((l) => l.startsWith("api "))).toHaveLength(before);
  });

  it("rejects other values and statuses, and still accepts a receipt without the field", () => {
    github(skipped);
    for (const over of [{ deploy_not_started: false }, { deploy_not_started: "yes" }, { status: "started" }]) {
      expect(run("record", URL, claim(over))).not.toBe(0);
      expect(out.at(-1)).toContain("error: deploy_not_started ");
    }
    expect(run("record", URL, claim({ deploy_not_started: undefined }))).toBe(0);
  });
});

it.each([
  ["queued before failure", 8, 70, 60, true],
  ["overlapping", 8, 85, 60, true],
  ["finished before failure", 8, 85, 82, false],
  ["older run finishing late", 6, 85, 60, false],
  ["new run missing the merge", 9, 85, 60, false],
  ["same run retried", 7, 75, 60, true],
] as const)("orders successful releases by run and completion (%s)", (_, databaseId, start, finish, accepted) => {
  const headSha = git("rev-parse", "HEAD");
  seed("github-actions", headSha);
  const first = { attempt: 1, databaseId: 7, headSha, createdAt: ago(100), startedAt: ago(95), updatedAt: ago(80),
    workflowName: "deploy", status: "completed", conclusion: "failure", url: "u" };
  const next = { ...first, databaseId, attempt: databaseId === 7 ? 2 : 1,
    headSha: databaseId === 9 ? git("rev-parse", "HEAD~1") : headSha,
    createdAt: databaseId === 7 ? first.createdAt : ago(90), startedAt: ago(start), updatedAt: ago(finish), conclusion: "success", url: "v" };
  for (const r of [first, next])
    writeFileSync(join(root, "run-" + r.databaseId + "-" + r.attempt + ".json"), JSON.stringify({ ...r, url: r.url + "/attempts/" + r.attempt }));
  writeFileSync(join(root, "runs.json"), JSON.stringify([next, first]));
  expect(run("due", "--auto")).toBe(0);
  const [row] = readLedger(ledger);
  expect(row.status).toBe(accepted ? "post_release_monitoring" : "recovering");
  if (accepted) {
    expect(row.delivery.receipts.map((r: any) => r.observed_at)).toEqual([first.startedAt, first.updatedAt, next.startedAt, next.updatedAt]);
    expect(queuePlan({}, deliveryTargets([row]), Date.now(), () => false).start[0].kind).toBe("delivery");
    expect(run("complete", URL)).toBe(2);
    expect(lastJson().missing).toContain("incident impact and containment receipt");
  }
  expect(run("due", "--auto")).toBe(0);
  expect(readLedger(ledger)[0].delivery.receipts).toEqual(row.delivery.receipts);
});

it("waits for the real start of a queued run, then reconciles its overlapping successor on the next pass", () => {
  const headSha = git("rev-parse", "HEAD");
  seed("github-actions", headSha);
  const queued = { attempt: 1, databaseId: 7, headSha, createdAt: ago(100), workflowName: "deploy", status: "queued", url: "u" };
  const first = { ...queued, startedAt: ago(95), updatedAt: ago(80), status: "completed", conclusion: "failure" };
  const next = { ...queued, databaseId: 8, createdAt: ago(90), url: "v" };
  const success = { ...next, startedAt: ago(85), updatedAt: ago(70), status: "completed", conclusion: "success" };
  const sync = (...runs: (typeof queued)[]) => {
    writeFileSync(join(root, "runs.json"), JSON.stringify(runs));
    for (const r of runs) writeFileSync(join(root, "run-" + r.databaseId + "-1.json"), JSON.stringify(r));
    expect(run("due", "--auto")).toBe(0);
    return readLedger(ledger)[0];
  };
  expect(sync(queued).delivery.receipts ?? []).toEqual([]);
  const failed = sync(next, first);
  expect(failed.status).toBe("recovering");
  expect(failed.delivery.receipts[0].observed_at).toBe(first.startedAt);
  // Make this row due without advancing the process-wide monotonic receipt clock.
  failed.delivery.next_check_at = ago(1);
  writeLedger(ledger, [failed]);
  const recovered = sync(success, first);
  expect(recovered.status).toBe("post_release_monitoring");
  expect(recovered.delivery.receipts.map((r: any) => r.status)).toEqual(["started", "failed", "started", "succeeded"]);
  expect(recovered.delivery.recovery_candidate.release_id).toBe("8");
});

describe("isolated Luna delivery", () => {
  const command = ["/usr/bin/env", "LANG=en_US.UTF-8", "/opt/bin/codex", "exec", "--json",
    "--skip-git-repo-check", "--model", "gpt-6-luna", "-c", 'model_reasoning_effort="high"', "<prompt>"];

  it("admits only the fixed profile and keeps security denied", () => {
    const job = { url: URL, kind: "delivery", scope: "delivery", attempts: 0 } as Job;
    const cfg = { worker_command: command };
    expect(providerHolds(root, job, 0, cfg).until.deny_list).toBe(0);
    expect(providerHolds(root, { ...job, kind: "security" }, 0, cfg).until.deny_list).toBe(Infinity);
    const args = argv(root, job, cfg);
    expect(args.slice(0, 8)).toEqual(["/opt/bin/codex", "exec", "--json", "--skip-git-repo-check", "--model", "gpt-6-luna", "--effort", "high"]);
    expect(args).toEqual(expect.arrayContaining(["--ignore-user-config", "--strict-config", "read-only", 'approval_policy="never"', "mcp_servers={}", "--no-subagents"]));
    for (const feature of ["shell_tool", "unified_exec", "apps", "plugins", "hooks", "multi_agent_v2"])
      expect(args[args.indexOf(feature) - 1]).toBe("--disable");
    for (const bad of [["codex", "exec", "prompt"], ["sh", ...command], [...command, "--dangerously-bypass-approvals-and-sandbox"],
      [...command.slice(0, -1), "-c", "features.shell_tool=true", "prompt"]]) {
      expect(deliveryArgs(bad, URL)).toBeNull();
      expect(() => argv(root, job, { worker_command: bad })).toThrow();
    }
  });

  it("records verified gaps only, ignores agent claims, and rejects stale evidence", async () => {
    seed("github-actions", A);
    const [row] = readLedger(ledger);
    row.delivery.investigation = "missing workflow";
    writeLedger(ledger, [row]);
    await investigate([URL], [process.execPath, "-e", 'const s = await Bun.stdin.text(); if (!s.includes("missing workflow") || s.includes("human_boundaries")) process.exit(1); console.log("completed")'], ledger);
    const [checked] = readLedger(ledger);
    expect(checked.status).toBe(row.status);
    expect(checked.delivery.investigation_check.missing).toEqual(["successful release"]);
    expect(checked.delivery.receipts).toBeUndefined();
    expect(recordInvestigation(row, ledger)).toBe(false);
    await expect(investigate([URL], [process.execPath, "-e", "process.exit(1)"], ledger)).rejects.toThrow();
    expect(readLedger(ledger)).toEqual([checked]);
  });
});
