import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { snapshot, summarize } from "./operational-snapshot.ts";

test("export keeps absent sources unknown, excludes payloads and never overwrites", () => {
  const root = mkdtempSync(join(tmpdir(), "snapshot-"));
  try {
    const db = new Database(join(root, "review-factory.db"));
    db.exec("CREATE TABLE records(file TEXT, data TEXT)");
    db.run("INSERT INTO records VALUES ('pull_requests.jsonl', ?)", [JSON.stringify({ url: "private", approval: { approved_at: "2026-01-01" } })]);
    db.close();
    const output = join(root, "new");
    snapshot(root, output);
    expect(readdirSync(output)).toHaveLength(7);
    for (const name of readdirSync(output)) {
      const text = readFileSync(join(output, name), "utf8");
      expect(text).not.toContain("private");
      const data = JSON.parse(text);
      expect(Number.isInteger(data.observed_at)).toBe(true);
      expect(Object.values(data).every((value) => value === null || ["number", "boolean"].includes(typeof value))).toBe(true);
      if (name === "APPROVAL-EVIDENCE.json") expect(data).toMatchObject({ approvals: 1, gate_records: 0, required_ci_verified: null });
      if (name === "ESCALATION-ACCESS.json") expect(data.restricted_arguments).toBeNull();
    }
    expect(() => snapshot(root, output)).toThrow();
  } finally { rmSync(root, { recursive: true }); }
});

test("configured launch is neither effective access nor custody; later answers are not prior", () => {
  const start = { event: "start" as const, url: "private", at: "2026-01-01T00:00:00Z" };
  const data = summarize([], [
    { ...start, kind: "security", launch: { profile_selected: true, deny_list_present: true, runner_configured: true } },
    { ...start, kind: "task", decision: { by: "human", at: "2026-01-02T00:00:00Z" } },
  ], null);
  expect(data["ESCALATION-ACCESS"]).toMatchObject({ restricted_arguments: 1, effective_read_only: null });
  expect(data["RUNNER-CREDENTIALS"].custody_verified).toBeNull();
  expect(data["HUMAN-DECISION"].all_linked_decisions_prior).toBe(false);
});
