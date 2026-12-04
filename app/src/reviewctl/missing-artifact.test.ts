import { describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadArtifact } from "./core.ts";

describe("loadArtifact", () => {
  it("treats a deleted frozen record as no evidence", () => {
    const root = mkdtempSync(join(tmpdir(), "ledger-"));
    const row = { url: "u", evidence_path: "review-artifacts/records/gone.json", evidence_sha256: "0".repeat(64) };
    expect(loadArtifact(row, root)).toBeNull();
  });
});
