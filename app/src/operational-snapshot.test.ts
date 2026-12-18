import { generateKeyPairSync, sign } from "node:crypto";
import { sha256, stableStringify } from "./lib/util.ts";
import { signedEvidence } from "./operational-receipts.ts";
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
    db.exec("CREATE TABLE pull_requests(key TEXT, pos INTEGER, data BLOB)");
    db.run("INSERT INTO pull_requests VALUES ('private', 0, jsonb(?))", [JSON.stringify({ url: "private", approval: { approved_at: "2026-01-01" } })]);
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


const before = "2026-01-01T00:00:00Z";
const after = "2026-01-01T00:00:01Z";
const start = { at: after, url: "subject", event: "start" as const };

test("history and original intake must bind to the same subject, time and event", () => {
  const decision = { at: before, by: "human" as const };
  const origin = { checked_at: before, author: true, label: true, marker: true };
  const history = [{ ...decision, id: start.url, choice: "run", options: ["run"] }];
  const intake = [{ event: "opened", url: start.url, trusted: true, at: before, origin }];
  const runs = [{ ...start, kind: "task", decision }, { ...start, kind: "security", origin }];
  const check = () => summarize([], runs, [], { history, intake });
  expect(check()["HUMAN-DECISION"].history_verified).toBe(true);
  expect(check()["ESCALATION-ORIGIN"].intake_verified).toBe(true);
  expect(check()["ESCALATION-ORIGIN"].rechecked_at_launch).toBeNull();
  history.push(history[0]);
  intake[0].trusted = false;
  expect(check()["HUMAN-DECISION"].history_verified).toBe(false);
  expect(check()["ESCALATION-ORIGIN"].intake_verified).toBe(false);
});

test("replays consecutive worker results, including missing and tampered transitions", () => {
  const raw = [true, true, true, false].map((is_error, index) => JSON.stringify({ type: "result", is_error, index }));
  const worker = raw.join("\n");
  const records = raw.map((line, index) => ({ sha256: sha256(line), error: index < 3 }));
  const alert = { event: "WORKER_FAILING", at: before, since: before, threshold: 3, results: records.slice(0, 3) };
  const recovery = { event: "WORKER_RECOVERED", at: after, since: before, threshold: 3, results: records.slice(3) };
  const check = (events: object[]) => summarize([], [], events, { worker })["WORKER-MONITOR"].full_streak_coverage;
  expect(check([alert, recovery])).toBe(true);
  expect(check([])).toBeNull();
  expect(check([alert])).toBeNull();
  expect(check([alert, { ...recovery, at: before }])).toBe(false);
  records[0].sha256 = sha256("changed");
  expect(check([alert, recovery])).toBe(false);
  const empty = summarize([], [], [], { worker: "", history: [], intake: [], root: "." });
  expect(empty["WORKER-MONITOR"].full_streak_coverage).toBeNull();
  expect(empty["DELIVERY-RECOVERY"].receipts_revalidated).toBeNull();
  expect(empty["APPROVAL-EVIDENCE"].gates_revalidated).toBeNull();
});

test("independent signatures, closed schema, source uniqueness, time and nonempty coverage", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const pem = publicKey.export({ format: "pem", type: "spki" }).toString();
  const payload = { control: "operations_verified", version: 1, subject_sha256: sha256(stableStringify(start)),
    source_sha256: sha256("test source"), started_at: after, ended_at: after, observed_at: after,
    counts: { operations: 1, reads: 1, writes: 0 } };
  const envelope = (value: object) => ({ payload: value, signature: sign(null, Buffer.from(stableStringify(value)), privateKey).toString("base64") });
  const read = (...items: object[]) => signedEvidence(items, pem, Date.parse(after) * 1000);
  const item = envelope(payload);
  const check = read(item);
  expect(check("operations_verified", [start])).toBe(true);
  expect(check("operations_verified", [start, { ...start, url: "other" }])).toBeNull();
  expect(check("operations_verified", [])).toBeNull();
  expect(read(envelope({ ...payload, counts: { operations: 1, reads: 0, writes: 1 } }))("operations_verified", [start])).toBe(false);
  expect(read(envelope({ ...payload, counts: { operations: 0, reads: 0, writes: 0 } }))("operations_verified", [start])).toBeNull();
  expect(() => read(item, item)).toThrow();
  expect(() => read({ ...item, payload: { ...payload, source_sha256: sha256("tampered") } })).toThrow();
  expect(() => read(envelope({ ...payload, observed_at: before }))).toThrow();
  expect(() => read(envelope({ ...payload, pass: true }))).toThrow();
});
