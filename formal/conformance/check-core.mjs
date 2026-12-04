// Golden ↔ code: compares packages/core (built to dist/) with formal/conformance/model.json, which the Lean model
// prints (formal/Conformance.lean). A mismatch means the TypeScript core and the proved model describe different
// machines: update the model (and its proofs) or the code, never this check alone.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { issueStage, ISSUE_STAGES, ACTIVE_STATUSES, ALL_STATUSES, PRE_MERGE, HUMAN_HOLD_LABEL, BOT_HOLD_LABEL,
  isRequested, scopeOf, takenByOther, DIRECT }
  from "../../packages/core/dist/index.js";

const model = JSON.parse(readFileSync(new URL("./model.json", import.meta.url), "utf8"));
const labelsOf = (mask) => model.vocab.filter((_, i) => (mask >> i) & 1);

assert.deepEqual([...ISSUE_STAGES], model.issue_stages, "ISSUE_STAGES order");
let table = "";
for (let r = 0; r < (1 << model.vocab.length) * 6; r++) {
  const stage = issueStage({ state: model.states[r % 2], state_reason: model.reasons[Math.floor(r / 2) % 3],
    labels: labelsOf(Math.floor(r / 6)) });
  table += ISSUE_STAGES.indexOf(stage);
}
const diff = [...table].findIndex((c, i) => c !== model.stage_table[i]);
assert.equal(diff, -1, `issueStage differs from the Lean model at row ${diff}: ` + JSON.stringify({
  state: model.states[diff % 2], state_reason: model.reasons[Math.floor(diff / 2) % 3], labels: labelsOf(Math.floor(diff / 6)),
  core: ISSUE_STAGES[table[diff]], lean: ISSUE_STAGES[model.stage_table[diff]] }));
assert.equal(table.length, model.stage_table.length);
assert.deepEqual([...ACTIVE_STATUSES], model.active_statuses, "ACTIVE_STATUSES");
assert.deepEqual([...ALL_STATUSES], model.all_statuses, "ALL_STATUSES");
assert.deepEqual([...PRE_MERGE].sort(), [...model.pre_merge].sort(), "PRE_MERGE");
assert.equal(HUMAN_HOLD_LABEL, model.hold_labels.human);
assert.equal(BOT_HOLD_LABEL, model.hold_labels.bot);
const reviewRows = model.review_table.map((_, m) => {
  const reqs = model.review_requests.filter((_, i) => (m >> i) & 1).map((r) => ({ ...r, from: null }));
  return (isRequested(reqs) ? "1" : "0") + (scopeOf(reqs) === DIRECT ? "-" : scopeOf(reqs));
});
assert.deepEqual(reviewRows, model.review_table, "isRequested / scopeOf vs Review.requested / scopeOf");
let taken = "";
for (let m = 0; m < 16; m++)
  taken += takenByOther({ reviewed: !!(m & 1), approved: !!(m & 2), botAuthor: !!(m & 4), reviewRequired: !!(m & 8) }) ? "1" : "0";
assert.equal(taken, model.taken_table, "takenByOther vs Review.takenByOther");
console.log(`core conforms to the Lean model (${table.length} stage rows)`);
