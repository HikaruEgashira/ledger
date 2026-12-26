import { afterAll } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Tests never depend on the local config/config.toml org.
process.env.REVIEW_ORG = "example-org";
// Nor on the ledger that runs them: neither its LEDGER_STATE_DIR nor the store this checkout resolves to.
// Bun.spawn without `env` passes the environment bun started with, so a test that starts a CLI must pass process.env.
const state = realpathSync(mkdtempSync(join(tmpdir(), "ledger-test-state-")));
process.env.LEDGER_STATE_DIR = state;
afterAll(() => rmSync(state, { recursive: true, force: true }));
