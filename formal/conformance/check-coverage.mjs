// formal/coverage.json ↔ repository: every covered ledger symbol still exists in its file, every Lean name it maps to
// is still defined, and the sync commit is known. A rename or removal fails here instead of leaving a stale table.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const root = new URL("../../", import.meta.url);
const formal = new URL("../", import.meta.url);
const cov = JSON.parse(readFileSync(new URL("coverage.json", formal), "utf8"));
const read = (base, p) => readFileSync(new URL(p, base), "utf8");
const word = (name) => new RegExp(`(^|[^A-Za-z0-9_])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^A-Za-z0-9_]|$)`, "m");

for (const e of cov.ledger) {
  const src = read(root, e.code);
  for (const s of e.symbols) assert.match(src, word(s), `${e.code}: covered symbol ${s} is gone; update formal/coverage.json and the model`);
  const lean = read(formal, e.lean);
  for (const t of e.theorems) assert.match(lean, word(t), `${e.lean}: ${t} (covering ${e.code}) is gone`);
}
for (const e of cov.host) {
  const lean = read(formal, e.lean);
  for (const t of e.theorems) assert.match(lean, word(t), `${e.lean}: ${t} (covering host ${e.code}) is gone`);
}
// A shallow clone (CI's depth-1 checkout) lacks older commits: fetch the one named before judging it missing.
const known = () => { try { execFileSync("git", ["cat-file", "-e", `${cov.sync.ledger}^{commit}`], { cwd: new URL(".", root).pathname, stdio: "ignore" }); return true; } catch { return false; } };
if (!known()) {
  try { execFileSync("git", ["fetch", "--quiet", "--no-tags", "--unshallow", "origin"], { cwd: new URL(".", root).pathname, stdio: "ignore" }); } catch {}
}
if (!known()) {
  assert.fail(`coverage.json sync.ledger ${cov.sync.ledger} is not a commit in this repository`);
}
console.log(`coverage: ${cov.ledger.length} ledger and ${cov.host.length} host entries resolve (sync ${cov.sync.ledger})`);
