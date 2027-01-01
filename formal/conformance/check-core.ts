// Golden ↔ code: compares packages/core with formal/conformance/model.json, which the Lean model
// prints (formal/Conformance.lean). A mismatch means the TypeScript core and the proved model describe different
// machines: update the model (and its proofs) or the code, never this check alone.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { issueStage, ISSUE_STAGES, ACTIVE_STATUSES, ALL_STATUSES, PRE_MERGE, HUMAN_HOLD_LABEL, BOT_HOLD_LABEL,
  isRequested, scopeOf, takenByOther, DIRECT, reviewRequests, peers, holdSettles,
  ADVISORY_TIMEOUT_MIN, decideGates, composeDecisions, stackDecision, whoOf, isBotLogin, repoExcluder, scopeExcluder, scopeExcluded,
  targetKind, targetFacts, blockingChecks,
  reconcileJob, freshJob, MAX_ATTEMPTS, classify, stackOf, reviewAction, mergeBlocks,
  START_HOLDS, HOST_HOLDS, startHold, hostHold, runsEscalated, unchangedHold, revivable, MAX_REVIVALS, pickStarts }
  from "../../packages/core/src/index.ts";

const model = JSON.parse(readFileSync(new URL("./model.json", import.meta.url), "utf8"));
const factoryOf = (k) => ({ intake: model.factory_intakes[k % 4],
  ...Object.fromEntries(model.factory_flags.map((name, i) => [name, Boolean((k >> (2 + i)) & 1)])) });

assert.deepEqual([...ISSUE_STAGES], model.issue_stages, "ISSUE_STAGES order");
let table = "";
for (let r = 0; r < model.factory_intakes.length * (1 << model.factory_flags.length) * 2 * model.reasons.length; r++) {
  const stage = issueStage({ state: model.states[r % 2], state_reason: model.reasons[Math.floor(r / 2) % model.reasons.length],
    factory: factoryOf(Math.floor(r / (2 * model.reasons.length))) });
  table += ISSUE_STAGES.indexOf(stage);
}
const diff = [...table].findIndex((c, i) => c !== model.stage_table[i]);
assert.equal(diff, -1, `issueStage differs from the Lean model at row ${diff}: ` + JSON.stringify({
  state: model.states[diff % 2], state_reason: model.reasons[Math.floor(diff / 2) % model.reasons.length], factory: factoryOf(Math.floor(diff / (2 * model.reasons.length))),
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
const admission = [false, true].flatMap(owned => [undefined, "old", "team"].flatMap(scope =>
  [null, "COMMENTED", "APPROVED"].map(state => {
    const row = { url: "https://github.com/example/repo/pull/1", intake: { source: "review-poller", scope },
      relevance: { verdict: "relevant", reason: owned ? "earlier judgment" : "owned review scope team" },
      live: { author: { login: "dev" }, latestReviews: state ? [{ author: { login: "peer" }, state }] : [] } };
    return targetFacts(row, scopeExcluder([{ name: "team", owned }], 0), new Set()).admitted ? "1" : "0";
  }))).join("");
assert.equal(admission, model.admission_table, "owned and optional rows vs Review.admitted");
// Legacy row fields: the same enumeration as Conformance.lean rowTable.
const INTAKES = [{ source: "review-poller", scope: "s" }, { source: "review-poller" }, { reason: "team poller" }, {}];
const EXTRA = [{ source: "gitlab-poller", from: null, scope: "u", strength: "optional", active: true },
  { source: "jira", from: null, scope: "direct", strength: "required", active: true }];
const rows = model.row_table.map((_, k) => {
  const row = { intake: INTAKES[k % 4] };
  const gh = [undefined, false, true][Math.floor(k / 4) % 3];
  if (gh !== undefined) row.review_request = { active: gh, reviewer: "me" };
  if (Math.floor(k / 12) % 2) row.ask = { task: "t", at: "a" };
  row.review_requests = EXTRA.filter((_, i) => (Math.floor(k / 24) >> i) & 1);
  const reqs = reviewRequests(row);
  return (isRequested(reqs) ? "1" : "0") + (scopeOf(reqs) === DIRECT ? "-" : scopeOf(reqs));
});
assert.deepEqual(rows, model.row_table, "reviewRequests vs Review.requestsOf");
// Peers: logins per Who; states as GitHub names them.
const WHO = { author: null, self: "Me", bot: "coderabbitai", human: "peer" };
const STATES = ["APPROVED", "CHANGES_REQUESTED", "COMMENTED", "DISMISSED", "PENDING"];
const PAIRS = Object.keys(WHO).flatMap((w) => STATES.map((s) => [w, s]));
const LISTS = [[], ...PAIRS.map((x) => [x]), ...PAIRS.flatMap((x) => PAIRS.map((y) => [x, y]))];
let peersOut = "";
for (const rv of LISTS) for (const bot of [false, true]) for (const req of [false, true]) {
  const author = bot ? "app/dependabot" : "dev";
  const live = { author: { login: author }, reviewDecision: req ? "REVIEW_REQUIRED" : "APPROVED",
    latestReviews: rv.map(([w, s]) => ({ author: { login: WHO[w] ?? author }, state: s })) };
  const p = peers(live, new Set(["me"]));
  peersOut += [p.reviewed, p.approved, takenByOther(p)].map((x) => (x ? "1" : "0")).join("");
}
assert.equal(peersOut, model.peers_table, "peers vs Review.peersOf");
let hold = "";
for (const o of [false, true]) for (const c of [false, true]) hold += holdSettles(o, c) ? "1" : "0";
assert.equal(hold, model.hold_table, "holdSettles vs Review.holdSettles");
// Gates: same enumeration as Conformance.lean GATES / upTo2.
assert.equal(ADVISORY_TIMEOUT_MIN, model.advisory_timeout_min, "ADVISORY_TIMEOUT_MIN");
const upTo2 = (xs) => [[], ...xs.map((x) => [x]), ...xs.flatMap((x) => xs.map((y) => [x, y]))];
const upTo3 = (xs) => [...upTo2(xs), ...xs.flatMap((x) => xs.flatMap((y) => xs.map((z) => [x, y, z])))];
const GATES = [false, true].flatMap((required) => ["pass", "pending", "fail", "unavailable"].flatMap((state) =>
  [0, ADVISORY_TIMEOUT_MIN, ADVISORY_TIMEOUT_MIN + 1].map((age) => ({ source: "g", required, state, age }))));
const D = { go: "g", wait: "w", blocked: "b" };
assert.equal(upTo2(GATES).map((gs) => D[decideGates(gs)]).join(""), model.gate_table, "decideGates vs Gate.decide");
// The same gates read off real checks (review agent = advisory), where a check can express the state.
const NOW = Date.parse("2026-12-04T12:00:00Z");
const toCheck = (g, i) => ({ name: g.required ? `build${i}` : `CodeRabbit${i}`,
  state: { pass: "success", pending: "pending", fail: "failure" }[g.state], since: new Date(NOW - g.age * 60_000).toISOString() });
const gateRows = model.gate_table;
upTo2(GATES).forEach((gs, i) => {
  if (gs.some((g) => g.state === "unavailable")) return;
  const { failed, pending } = blockingChecks(gs.map(toCheck), NOW, ["CodeRabbit0", "CodeRabbit1"]);
  assert.equal(failed.length ? "b" : pending.length ? "w" : "g", gateRows[i], `blockingChecks row ${i}`);
});
const DEC = ["go", "wait", "blocked"];
assert.equal(upTo3(DEC).map((ds) => D[composeDecisions(ds)]).join(""), model.compose_table, "composeDecisions vs Gate.compose");
const SP = { single: "1", stack: "s", skip: "k" };
let stacks = "";
for (let m = 0; m < 32; m++) for (const members of upTo2(DEC))
  stacks += SP[stackDecision({ baseKnown: !!(m & 1), single: !!(m & 2), branching: !!(m & 4), rootOnDefault: !!(m & 8), isTop: !!(m & 16), members })];
assert.equal(stacks, model.stack_table, "stackDecision vs Gate.stackDecision");
// Logins.
const W = { unknown: "u", author: "a", self: "s", bot: "b", human: "h" };
assert.equal(model.authors.flatMap((a) => model.logins.map((l) => W[whoOf(l, a, new Set(["me"]))])).join(""), model.who_table, "whoOf vs Review.whoOf");
assert.equal(model.logins.map((l) => (isBotLogin(l) ? "1" : "0")).join(""), model.bot_table, "isBotLogin vs Review.isBotLogin");
// Globs: repoExcluder on a PR URL of the repo.
assert.equal(model.patterns.flatMap((p) => model.repos.map((r) => (repoExcluder([p])(`https://github.com/${r}/pull/1`) ? "1" : "0"))).join(""),
  model.glob_table, "repoExcluder vs Review.glob");
let scopes = "";
for (let m = 0; m < 128; m++)
  scopes += scopeExcluded({ known: !!(m & 1), direct: !!(m & 2), anyScopes: !!(m & 4), repoExcluded: !!(m & 8), restricted: !!(m & 16), allowed: !!(m & 32), tooOld: !!(m & 64) }) ? "1" : "0";
assert.equal(scopes, model.scope_table, "scopeExcluded vs Review.scopeExcluded");
// Targets: the decision on facts, and the facts read off a real ledger row.
const STATUS = ["candidate", "queued", "approval_pending_verification", "other"];
const VERIF = ["none", "pending", "rejected", "unknown", "landed"];
const RAW_VERIF = [undefined, "pending", "write-rejected", "write-outcome-unknown", "verified"];
const K = (k) => (k === "triage" ? "t" : k === "review" ? "r" : k === "verify" ? "v" : "-");
let facts = "", fromRows = "";
for (let k = 0; k < 4 * 5 * 64; k++) {
  const m = Math.floor(k / 20);
  const f = { status: STATUS[k % 4], verification: VERIF[Math.floor(k / 4) % 5], excluded: !!(m & 1), draft: !!(m & 2),
    admitted: !!(m & 4), approvedSame: !!(m & 8), evidence: !!(m & 16), relevant: !!(m & 32) };
  facts += K(targetKind(f));
  const head = "a".repeat(40);
  const row = { url: "u", status: f.status === "other" ? "approved" : f.status,
    live: { headRefOid: head, isDraft: f.draft, author: { login: "dev" },
      latestReviews: f.admitted ? [] : [{ author: { login: "peer" }, state: "COMMENTED" }] },
    approval: { head_sha: f.approvedSame ? head : "b".repeat(40), verification: RAW_VERIF[Math.floor(k / 4) % 5] },
    evidence_sha256: f.evidence ? "e" : null, ...(f.relevant ? { relevance: { verdict: "relevant" } } : {}) };
  fromRows += K(targetKind(targetFacts(row, () => f.excluded, new Set(["me"]))));
}
assert.equal(facts, model.target_table, "targetKind vs Review.targetKind");
assert.equal(fromRows, model.target_table, "targetFacts on ledger rows vs Review.targetKind");
// Reconciliation: same enumeration as Conformance.lean JOBS × targets.
assert.equal(MAX_ATTEMPTS, model.max_attempts, "MAX_ATTEMPTS");
const JS = ["waiting", "running", "done", "exhausted"], JK = [undefined, "authored", "task", "judge"];
const JC = { waiting: "w", running: "r", done: "d", exhausted: "x" };
const NOWR = Date.parse("2026-12-04T12:00:00Z");
const jobs = [null];
for (let k = 0; k < 4 * 4 * 2 * 128; k++) {
  const m = Math.floor(k / 32), bit = (n, i) => !!((n >> i) & 1);
  jobs.push({ url: "u", state: JS[k % 4], attempts: bit(Math.floor(k / 16), 0) ? 3 : 0, head: `h${+bit(m, 0)}`,
    updated: `2026-12-04T10:00:0${+bit(m, 1)}Z|c${+bit(m, 2)}`, kind: JK[Math.floor(k / 4) % 4], pid: bit(m, 3) ? 1 : 2,
    exit_code: bit(m, 4) ? 0 : 1, rate_limited_until: bit(m, 5) ? "2026-12-04T13:00:00Z" : undefined,
    nudge_session: bit(m, 6) ? "s" : undefined, enqueued_at: "", priority: 50, scope: "s" });
}
const out = (j) => (j ? JC[j.state] + j.attempts + j.head.slice(1) + j.updated[18] + j.updated.split("|")[1].slice(1) : "-----");
let rec = "";
for (const j of jobs) for (const [owes, own] of [[null], [false, false], [true, false], [false, true], [true, true]]) {
  // ownAct: the target's activity (10:00:00) is no later than the job's last finish.
  const jj = j && { ...j, finished_at: own ? "2026-12-04T11:00:00Z" : "2026-12-04T09:00:00Z" };
  const t = owes === null ? undefined : { url: "u", head: "h0", updated: "2026-12-04T10:00:00Z|c0", kind: j?.kind, requested: owes, scope: "s", priority: 50, evidence: null };
  let r = jj ? reconcileJob(structuredClone(jj), t, NOWR, (pid) => pid === 1).job : null;
  if (!r && t) r = freshJob(t, "");
  rec += out(r);
}
assert.equal(rec.length, model.reconcile_table.length, "reconcile table size");
const rdiff = [...rec].findIndex((c, i) => c !== model.reconcile_table[i]);
assert.equal(rdiff, -1, `reconcileJob differs from Reconcile.step at row ${Math.floor(rdiff / 5)}: core ${rec.slice(rdiff - rdiff % 5, rdiff - rdiff % 5 + 5)} lean ${model.reconcile_table.slice(rdiff - rdiff % 5, rdiff - rdiff % 5 + 5)}`);
// Authored classification and stacks.
const RC = { mergeable: "m", draft: "d", conflicting: "c", ci_failed: "f", re_request: "r", needs_reviewer: "n", waiting_ci: "w", review_requested: "q", blocked: "b", behind: "u", unresolved_threads: "t" };
const RESP = [[true, true], [true, false], [false, true], [false, false]];
let cls = "";
for (const isDraft of [false, true]) for (const mergeable of ["MERGEABLE", "CONFLICTING", "UNKNOWN"])
  for (const mergeStateStatus of ["CLEAN", "HAS_HOOKS", "DIRTY", "BLOCKED", "BEHIND", "BLOCKED_THREADS", "UNKNOWN"])
    for (const checks of [null, "SUCCESS", "FAILURE", "ERROR", "PENDING", "EXPECTED"])
      for (const rs of upTo2(RESP)) for (const p of [0, 1])
        cls += RC[classify({ isDraft, mergeable, mergeStateStatus: mergeStateStatus === "BLOCKED_THREADS" ? "BLOCKED" : mergeStateStatus, unresolvedThreads: mergeStateStatus === "BLOCKED_THREADS", checks },
          { pending: p ? ["x"] : [], responded: rs.map(([a, c], i) => ({ login: `r${i}`, state: a ? "APPROVED" : "CHANGES_REQUESTED", canPush: c })) })];
assert.equal(cls, model.classify_table, "classify vs Authored.classify");
const NODES = ["main", "a", "b"].flatMap((b) => [undefined, "a", "b"].map((h) => [b, h]));
const graphs = [...NODES.map((x) => [x]), ...NODES.flatMap((x) => NODES.map((y) => [x, y])),
  ...NODES.flatMap((x) => NODES.flatMap((y) => NODES.map((z) => [x, y, z])))];
const chains = graphs.flatMap((g) => {
  const rows = g.map(([base_ref, head_ref], id) => ({ id, repository: "r", base_ref, head_ref }));
  return rows.map((row) => stackOf(row, rows).map((n) => n.id).join(""));
});
assert.deepEqual(chains, model.stackof_table, "stackOf vs Authored.stackOf");
// Review action.
const AC = { review: "r", changes_requested: "c", escalation: "h", wait_ci: "w", approve: "a" };
const VERD = ["approve", "changes_requested", "escalation"];
const FIELDS = ["artifact", "integrity", "draft", "mergeHard", "mergeLazy", "failed", "pending", "changeActive", "threads", "blocking", "incident", "incomplete"];
let acts = "";
for (let k = 0; k < 3 * 4096; k++) {
  const m = Math.floor(k / 3);
  const f = Object.fromEntries(FIELDS.map((n, i) => [n, !!((m >> i) & 1)]));
  acts += AC[reviewAction({ ...f, verdict: VERD[k % 3] }).action];
}
assert.equal(acts, model.action_table, "reviewAction vs Action.reviewAction");
// Mergeability: every value GitHub reports, grouped as the model groups them.
const BC = (b) => (b === null ? "-" : b[0]);
for (const [mi, ms] of [["MERGEABLE"], ["UNKNOWN"], ["CONFLICTING", "", null, undefined]].entries())
  for (const [si, ss] of [["CLEAN", "BLOCKED", "HAS_HOOKS"], ["UNSTABLE"], ["UNKNOWN"], ["DIRTY", "BEHIND", "DRAFT", "", null, undefined]].entries())
    for (let b = 0; b < 8; b++) for (const mergeable of ms) for (const state of ss) {
      const r = mergeBlocks({ mergeable, state, failed: !!(b & 1), pending: !!(b & 2), notGreen: !!(b & 4) });
      const at = 2 * (8 * (4 * mi + si) + b);
      assert.equal(BC(r.mergeable) + BC(r.state), model.merge_table.slice(at, at + 2), `mergeBlocks ${mergeable} ${state} ${b}`);
    }
// Start decision. A hold added in code alone fails here: the lists must be the model's.
assert.deepEqual([...START_HOLDS], model.start_holds, "START_HOLDS vs Start.HOLDS");
assert.deepEqual([...HOST_HOLDS], model.host_holds, "HOST_HOLDS vs Start.HOST_HOLDS");
const idx = (list, h) => (h === null ? "-" : String(list.indexOf(h)));
const on = (k, i) => !!((k >> i) & 1);
const str = (n, f) => Array.from({ length: n }, (_, k) => f(k)).join("");
assert.equal(str(2048, (k) => idx(START_HOLDS, startHold({ until: Object.fromEntries(START_HOLDS.map((h, i) => [h, on(k, i) ? (i % 2 ? Infinity : 2) : 1])),
  nudge: on(k, 9), trigger: on(k, 10) }, 1))), model.start_table, "startHold vs Start.startHold");
assert.equal(str(8, (k) => idx(HOST_HOLDS, hostHold(Object.fromEntries(HOST_HOLDS.map((h, i) => [h, on(k, i) ? 2 : 1])), 1))), model.host_table, "hostHold");
assert.equal(str(32, (k) => +runsEscalated({ configured: on(k, 0), handedOff: on(k, 1), last: on(k, 2), sameRunner: on(k, 3), limited: on(k, 4) })), model.route_table, "runsEscalated");
assert.deepEqual(Array.from({ length: 8 }, (_, s) => String(unchangedHold(60, s))), model.unchanged_table, "unchangedHold");
assert.equal(MAX_REVIVALS, model.max_revivals, "MAX_REVIVALS");
// task and review are both kinds: a row that is both has no job in code, and the task rule decides it in the model.
assert.equal(str(320, (k) => { const m = Math.floor(k / 5);
  return +revivable({ kind: on(m, 0) ? "task" : on(m, 1) ? undefined : "authored", requested: on(m, 2), state: on(m, 3) ? "exhausted" : "waiting",
    peer_ok: on(m, 4), exit_code: on(m, 5) ? 0 : 1, revivals: k % 5 }); }), model.revive_table, "revivable");
const RK = [undefined, "0", "1"];
const grow = (xs) => xs.flatMap((l) => RK.map((kind) => [...l, { kind }]));
const lists = [[[]]]; for (let i = 0; i < 4; i++) lists.push(grow(lists[i]));
assert.deepEqual(lists.flat().flatMap((l) => [0, 1, 2, 3, 4].map((s) => pickStarts(l, { 0: 1 }, (x) => (x === "0" ? 2 : 1), s).map((j) => j.kind ?? "r").join(""))),
  model.pick_table, "pickStarts");
console.log(`core conforms to the Lean model (${table.length} stage rows)`);
