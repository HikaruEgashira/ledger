// Every theorem the docs cite must be one Axioms.lean checks, so a rename cannot leave the docs stale.
import { readFileSync } from "node:fs";
const doc = readFileSync(new URL("../../docs/formal-verification.md", import.meta.url), "utf8");
const axioms = readFileSync(new URL("../Axioms.lean", import.meta.url), "utf8");
const checked = new Set([...axioms.matchAll(/#print axioms (\S+)/g)].map((m) => m[1]));
const missing = [...new Set([...doc.matchAll(/`(Formal\.[\w.]+)`/g)].map((m) => m[1]))].filter((n) => !checked.has(n));
if (missing.length) { console.error(`docs cite theorems Axioms.lean does not check: ${missing.join(", ")}`); process.exit(1); }
