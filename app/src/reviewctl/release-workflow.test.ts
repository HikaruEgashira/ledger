import { afterEach, describe, expect, it, spyOn, mock } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { sha256 } from "../lib/util.ts";
import { commandApprove } from "./commands.ts";
import { type GhResult, ghWorkflowNames, newRow, requireReleaseWorkflow, ROOT, writeLedger } from "./core.ts";

const URL = "https://github.com/example-org/x/pull/1";
const A = "a".repeat(40);
const B = "b".repeat(40);

type Entry = { name: string; type?: string; text?: string | null; isTruncated?: boolean; isBinary?: boolean };
const tree = (entries: Entry[]) => ({
  data: { repository: { object: { __typename: "Tree", entries: entries.map(({ name, type = "blob", text = "", isTruncated = false, isBinary = false }) =>
    ({ name, type, object: type === "blob" ? { text, isTruncated, isBinary } : {} })) } } },
});
const WORKFLOWS = tree([
  { name: "terraform.yml", text: "name: Terraform\non: push\njobs: {}\n" },
  { name: "ci.yaml", text: "on: push\njobs: {}\n" },
  { name: "README.md", text: "not a workflow: [" },
  { name: "scripts", type: "tree" },
]);
const answer = (payload: unknown, calls: string[][] = []) => (args: string[]): GhResult => {
  calls.push(args);
  return { returncode: 0, stdout: typeof payload === "string" ? payload : JSON.stringify(payload), stderr: "" };
};
const plan = (identifier: string) => ({
  release: { mode: "github-actions", identifier, environment: "production" },
  monitoring: { window_minutes: 30, signals: [{ name: "errors", source: "siem", healthy_when: "low", failure_when: "high" }] },
  recovery: { preferred_strategy: "rollback", procedure: ["revert"], verification: ["check"], human_boundaries: [] },
});
const row = { url: URL, live: { headRefOid: B, baseRefOid: A } };
const check = (identifier: string, payload: unknown = WORKFLOWS) => () => requireReleaseWorkflow(row, plan(identifier), answer(payload));

describe("ghWorkflowNames", () => {
  it("reads every workflow of the head SHA in one GraphQL call", () => {
    const calls: string[][] = [];
    expect(ghWorkflowNames("example-org/x", B, answer(WORKFLOWS, calls))).toEqual(["Terraform", ".github/workflows/ci.yaml"]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.slice(0, 2)).toEqual(["api", "graphql"]);
    expect(calls[0]).toContain(`expression=${B}:.github/workflows`);
    expect(calls[0]).toContain("owner=example-org");
    expect(calls[0]).toContain("name=x");
  });
  it("refuses a head that is not a commit SHA without calling GitHub", () => {
    const calls: string[][] = [];
    expect(() => ghWorkflowNames("example-org/x", "main", answer(WORKFLOWS, calls))).toThrow("workflow revision is invalid");
    expect(calls).toEqual([]);
  });
});

describe("requireReleaseWorkflow", () => {
  it("accepts a match alongside an unreadable file, and uses the head when there is no merge tree", () => {
    const partial = tree([{ name: "bad.yml", text: "name: [" }, { name: "ok.yml", text: "name: Publish" }]);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(check("Publish", partial)).not.toThrow();
      requireReleaseWorkflow(row, plan("Terraform"), args =>
        answer(args.includes(`expression=${B}:.github/workflows`) ? WORKFLOWS : { data: { repository: { object: null } } })(args));
      expect(warn).not.toHaveBeenCalled();
    } finally { warn.mockRestore(); }
  });
  it("follows the merged tree: what main added counts, what the PR removed does not", () => {
    const merged = tree([{ name: "publish.yml", text: "name: Publish" }]);
    const run = (args: string[]) => answer(args.includes("expression=refs/pull/1/merge:.github/workflows") ? merged : WORKFLOWS)(args);
    expect(() => requireReleaseWorkflow(row, plan("Publish"), run)).not.toThrow();
    expect(() => requireReleaseWorkflow(row, plan("Terraform"), run)).toThrow('workflow names: "Publish"');
  });
  it("accepts the exact workflow name", () => expect(check("Terraform")).not.toThrow());
  it("accepts the file path of a workflow without a name", () => expect(check(".github/workflows/ci.yaml")).not.toThrow());
  it("does not look anything up for a release that is not github-actions", () => {
    const calls: string[][] = [];
    requireReleaseWorkflow(row, { release: { mode: "external", identifier: "argo", environment: "production" } }, answer(WORKFLOWS, calls));
    requireReleaseWorkflow(row, { release: { mode: "not_applicable", reason: "docs" } }, answer(WORKFLOWS, calls));
    expect(calls).toEqual([]);
  });
  it("rejects an identifier that differs only in case and lists the candidates", () => {
    expect(check("terraform")).toThrow(
      `delivery.release.identifier "terraform" is not a workflow name once this PR is merged; workflow names: ".github/workflows/ci.yaml", "Terraform"`,
    );
  });
  it("rejects the file name of a workflow that has a name", () => expect(check(".github/workflows/terraform.yml")).toThrow("is not a workflow name"));
  it("rejects surrounding whitespace", () => expect(check("Terraform ")).toThrow("is not a workflow name"));

  const unreadable: [string, () => void, string][] = [
    ["a timeout", () => requireReleaseWorkflow(row, plan("Terraform"), () => "timeout"), "workflow lookup timed out"],
    ["a failed call", () => requireReleaseWorkflow(row, plan("Terraform"), () => ({ returncode: 1, stdout: "", stderr: "HTTP 502" })), "workflow lookup failed: HTTP 502"],
    ["truncated JSON", check("Terraform", '{"data":'), "workflow lookup returned invalid JSON"],
    ["GraphQL errors", check("Terraform", { ...WORKFLOWS, errors: [{ message: "x" }] }), "workflow lookup returned no repository data"],
    ["a missing repository", check("Terraform", { data: { repository: null } }), "workflow lookup returned no repository data"],
    ["a file in place of the directory", check("Terraform", { data: { repository: { object: { __typename: "Blob" } } } }), ".github/workflows is not a directory"],
    ["a truncated file", check("Terraform", tree([{ name: "terraform.yml", text: "name: Terraform\n", isTruncated: true }])), "cannot read .github/workflows/terraform.yml: GitHub truncated its content"],
    ["a file without text", check("Terraform", tree([{ name: "terraform.yml", text: null, isBinary: true }])), "cannot read .github/workflows/terraform.yml: GitHub returned no text for it"],
    ["invalid YAML", check("Terraform", tree([{ name: "bad.yml", text: "name: [unclosed\n" }])), "cannot read .github/workflows/bad.yml: it is not valid YAML"],
    ["a file that is not a mapping", check("Terraform", tree([{ name: "list.yml", text: "- a\n" }])), "cannot read .github/workflows/list.yml: it is not a YAML mapping"],
    ["a name that is not a string", check("Terraform", tree([{ name: "n.yml", text: "name: [Terraform]\n" }])), "cannot read .github/workflows/n.yml: its name is not a string"],
  ];
  it.each(unreadable)("reports uncertainty without blocking indefinitely on %s", (_, run, reason) => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(run).not.toThrow();
      expect(warn.mock.calls[0]?.[0]).toContain(reason);
    } finally { warn.mockRestore(); }
  });
  it("rejects an empty workflow directory on both refs", () => {
    expect(check("Terraform", tree([]))).toThrow("workflow names: (none)");
  });
});

describe("approve", () => {
  let dir: string | undefined, bin: string | undefined;
  afterEach(() => {
    mock.restore();
    delete process.env.REVIEWCTL_GH;
    for (const d of [dir, bin]) if (d) rmSync(d, { recursive: true, force: true });
  });

  /** A ready row whose evidence plans a github-actions release, and a gh that serves the PR and the workflows. */
  function ready(identifier: string, workflows: unknown = WORKFLOWS) {
    dir = mkdtempSync(join(ROOT, ".test-release-workflow-"));
    bin = mkdtempSync(join(tmpdir(), "release-workflow-gh-"));
    const at = new Date().toISOString();
    const live = { url: URL, state: "OPEN", isDraft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", baseRefOid: A, headRefOid: B,
      updatedAt: at, statusCheckRollup: [], reviews: [], latestReviews: [], comments: [], author: { login: "author" } };
    const body = JSON.stringify({
      schema_version: 1, url: URL, base_sha: A, head_sha: B, reviewed_at: at, verdict: "approve", notes: "変更を確認した。",
      coverage: { diff: "pass", security: "pass", tests: "not_applicable", tests_not_applicable_reason: "config" },
      review_threads: { method: "gh", unresolved: 0, verified_at: at, pr_updated_at: at },
      findings: [], escalation: { required: false }, delivery: plan(identifier),
    });
    writeFileSync(join(dir, "review.json"), body);
    writeFileSync(join(bin, "pr.json"), JSON.stringify(live));
    writeFileSync(join(bin, "workflows.json"), JSON.stringify(workflows));
    const gh = join(bin, "gh");
    // Every call is logged, so a test can show that no review was posted.
    writeFileSync(gh, `#!/bin/sh\necho "$*" >> "${bin}/calls"\ncase "$1 $2" in\n"pr view") cat "${bin}/pr.json";;\n"api graphql") cat "${bin}/workflows.json";;\n*) exit 1;;\nesac\n`);
    chmodSync(gh, 0o755);
    process.env.REVIEWCTL_GH = gh;
    const ledger = join(dir, "pull_requests");
    writeLedger(ledger, [{ ...newRow(URL, 50), status: "ready_to_approve", relevance: { verdict: "relevant" },
      evidence_path: relative(ROOT, join(dir, "review.json")), evidence_sha256: sha256(body) }]);
    const out: string[] = [];
    spyOn(process.stdout, "write").mockImplementation((s: unknown) => (out.push(String(s).trim()), true));
    const calls = () => (existsSync(join(bin!, "calls")) ? readFileSync(join(bin!, "calls"), "utf8").trim().split("\n") : []);
    return { ledger, out, calls };
  }

  it("a dry run accepts the exact workflow name", () => {
    const { ledger, out } = ready("Terraform");
    commandApprove({ ledger, url: URL });
    expect(JSON.parse(out.at(-1)!)).toEqual({ action: "approve", execute: false, url: URL });
  });
  it("a dry run rejects a name that differs only in case", () => {
    const { ledger, out } = ready("terraform");
    expect(() => commandApprove({ ledger, url: URL })).toThrow('"terraform" is not a workflow name');
    expect(out).toEqual([]);
  });
  it("a dry run rejects when neither ref has a workflows directory", () => {
    const { ledger } = ready("Terraform", { data: { repository: { object: null } } });
    expect(() => commandApprove({ ledger, url: URL })).toThrow("workflow names: (none)");
  });
});
