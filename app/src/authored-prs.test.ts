import { assertOrgReadable } from "./lib/org-readable.ts";
import { expect, test, setSystemTime } from "bun:test";
import * as store from "./lib/store.ts";
import { keepConflict, ball, adminEligible, classify, isDispatched, mergeCheck, reviewers, stackPlan, toRow, withThreadBlocker, type Reviewers } from "./authored-prs.ts";

const base = { isDraft: false, mergeable: "MERGEABLE", mergeStateStatus: "BLOCKED", checks: "SUCCESS" };
const rv = (pending: string[], responded: [string, string, boolean?][] = []): Reviewers => ({
  pending,
  responded: responded.map(([login, state, canPush = true]) => ({ login, state, canPush })),
});

test("classify by PR state", () => {
  expect(classify({ ...base, mergeStateStatus: "CLEAN" }, rv([]))).toBe("mergeable");
  expect(classify({ ...base, isDraft: true }, rv(["a"]))).toBe("draft");
  expect(classify({ ...base, mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" }, rv(["a"]))).toBe("conflicting");
  expect(classify({ ...base, checks: "FAILURE" }, rv(["a"]))).toBe("ci_failed");
});

test("classify by reviewer state", () => {
  expect(classify(base, rv(["a", "team:x"]))).toBe("review_requested");
  expect(classify({ ...base, checks: "PENDING" }, rv(["a"]))).toBe("waiting_ci");
  expect(classify({ ...base, checks: "PENDING" }, rv([]))).toBe("waiting_ci");
  expect(classify({ ...base, checks: "EXPECTED" }, rv([]))).toBe("waiting_ci");
  expect(classify({ ...base, checks: "PENDING" }, rv([], [["b", "APPROVED", false]]))).toBe("waiting_ci");
  expect(classify({ ...base, checks: "PENDING" }, rv([], [["b", "COMMENTED"]]))).toBe("re_request");
  expect(classify(base, rv(["a"], [["b", "COMMENTED"]]))).toBe("re_request");
  expect(classify(base, rv([], [["b", "DISMISSED"]]))).toBe("re_request");
  expect(classify(base, rv([], [["b", "CHANGES_REQUESTED"]]))).toBe("re_request");
  expect(classify(base, rv([]))).toBe("needs_reviewer");
  expect(classify(base, rv([], [["b", "APPROVED", false]]))).toBe("needs_reviewer");
  expect(classify(base, rv(["a"], [["b", "APPROVED"]]))).toBe("review_requested");
  expect(classify(base, rv([], [["b", "APPROVED"]]))).toBe("blocked");
});

test("reviewers drops bots, self and re-requested reviewers", () => {
  const r = reviewers({
    author: { login: "me" },
    reviewRequests: { nodes: [{ requestedReviewer: { __typename: "User", login: "a" } }, { requestedReviewer: { __typename: "Team", slug: "t" } }] },
    latestReviews: {
      nodes: [
        { state: "COMMENTED", authorCanPushToRepository: true, author: { __typename: "User", login: "a" } },
        { state: "COMMENTED", authorCanPushToRepository: false, author: { __typename: "Bot", login: "coderabbitai" } },
        { state: "APPROVED", authorCanPushToRepository: false, author: { __typename: "User", login: "b" } },
      ],
    },
  });
  expect(r).toEqual({ pending: ["a", "team:t"], responded: [{ login: "b", state: "APPROVED", canPush: false }] });
});

test("mergeCheck", () => {
  const live = { url: "u", number: 1, title: "t", isDraft: false, state: "OPEN", headRefOid: "a", author: { login: "me" }, repository: { nameWithOwner: "o/r" }, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", reviewDecision: "APPROVED" };
  const row = toRow(live, "");
  expect(mergeCheck(row, live, "me", "SQUASH")).toEqual({ ok: true, method: "--squash", now: true });
  const ready = { ...live, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", autoMergeRequest: { enabledAt: "t" } };
  expect(mergeCheck(row, ready, "me", "MERGE")).toEqual({ ok: true, method: "--merge", now: true });
  expect(mergeCheck(row, { ...live, headRefOid: "b" }, "me", "MERGE").ok).toBe(false);
  expect(mergeCheck(row, live, "other", "MERGE").ok).toBe(false);
  expect(mergeCheck(row, { ...live, state: "MERGED" }, "me", "MERGE").ok).toBe(false);
  expect(mergeCheck(row, { ...live, isDraft: true }, "me", "MERGE").ok).toBe(false);
  const empty = toRow({ ...live, changedFiles: 0 }, "");
  expect(mergeCheck(row, { ...live, changedFiles: 0 }, "me", "MERGE").ok).toBe(false);
  expect(authoredTargets([empty], {})).toMatchObject([{ scope: "authored-empty" }]);
  expect(responded(empty, {})).toBe(false);
  expect(authoredTargets([toRow({ ...live, changedFiles: 0, isDraft: true }, "")], {})).toEqual([]);
  expect(mergeCheck(row, { ...live, changedFiles: 0, isDraft: true }, "me", "MERGE").ok).toBe(false);
  expect(mergeCheck(row, { ...live, changedFiles: 0, headRefOid: "b" }, "me", "MERGE").ok).toBe(false);
  expect(mergeCheck(row, { ...live, mergeStateStatus: "BLOCKED", autoMergeRequest: { enabledAt: "t" } }, "me", "MERGE").ok).toBe(false);
});

test("ball", () => {
  expect(ball("mergeable")).toBe("mine_ready_to_merge");
  expect(ball("re_request")).toBe("mine_changes_requested");
  expect(ball("needs_reviewer")).toBe("mine_changes_requested");
  expect(ball("review_requested")).toBe("mine_review_requested");
  expect(ball("waiting_ci")).toBe("mine_review_requested");
});

import { authoredTargets, responded, type AuthoredRow } from "./authored-prs.ts";
const arow = (over: Partial<AuthoredRow>): AuthoredRow =>
  ({ url: "u", head_sha: "h", status: "mine_changes_requested", reason: "ci_failed", pending_reviewers: [], responded_reviewers: [], ...over }) as AuthoredRow;

test("authoredTargets queues my-turn PRs except drafts and dispatched heads", () => {
  const rows = [arow({ url: "a" }), arow({ url: "b", reason: "draft" }), arow({ url: "c", status: "mine_review_requested" }), arow({ url: "d" })];
  const t = authoredTargets(rows, { d: { head: "h", reason: "x", at: "t" } });
  expect(t.map((x) => x.url)).toEqual(["a"]);
  expect(authoredTargets([arow({ url: "d", head_sha: "new" })], { d: { head: "h", reason: "x", at: "t" } }).length).toBe(1);
});

import { assertLiveAuthored, check, START_AUTHORED } from "./authored-prs.ts";
test("a draft stays visible but never starts or resumes a worker, even with a legacy ready record", () => {
  const path = pj(mkdtempSync(pj(tmpdir(), "auth-")), "authored_prs");
  const url = "https://github.com/acme/app/pull/1";
  const live = { url, number: 1, isDraft: true, state: "OPEN", headRefOid: "h", author: { login: "me" },
    repository: { nameWithOwner: "acme/app" }, changedFiles: 1, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN",
    commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] } };
  const row = toRow(live, "");
  const cached = { ...row, dor: [] };
  expect(authoredTargets([cached], {})).toEqual([]);
  expect(pendingDecisions([cached], { [url]: { head: "h", at: "t", reason: "q" } }, {})).toEqual([]);
  const before = toRow({ ...live, isDraft: false }, "");
  writeAuthored(path, [before]);
  expect(check(path, url, false, () => JSON.stringify({ data: { repository: { pullRequest: { ...live, isDraft: false, mergeStateStatus: "DIRTY" } } } }))).toBe(START_AUTHORED);
  expect(() => check(path, url, false, () => JSON.stringify({ data: { repository: { pullRequest: {} } } }))).toThrow("draft state");
  for (const strict of [false, true]) {
    expect(check(path, url, strict, () => JSON.stringify({ data: { repository: { pullRequest: { ...live, mergeable: "UNKNOWN" } } } }))).toBe(0);
    expect(readAuthored(path)).toMatchObject([{ url, reason: "draft", status: "mine_changes_requested" }]);
  }
  const view = () => ({ live, viewer: "me", defaultMethod: "SQUASH" });
  expect(() => assertLiveAuthored(before, view)).toThrow("non-draft");
  expect(() => assertLiveAuthored(before, () => ({ ...view(), live: { ...live, isDraft: false } }))).not.toThrow();
  expect(mergeCheck(before, live, "me", "SQUASH").ok).toBe(false);
});

test("conflicting PRs get their own scope so the queue can pick a cheaper model", () => {
  expect(authoredTargets([arow({ reason: "conflicting" })], {})[0].scope).toBe("authored-conflicting");
  expect(authoredTargets([arow({ reason: "ci_failed" })], {})[0].scope).toBe("authored-ci_failed");
});

test("responded means the ball left the author", () => {
  expect(responded(arow({}), {})).toBe(false);
  expect(responded(arow({ status: "mine_review_requested" }), {})).toBe(true);
  expect(responded(arow({ status: "mine_ready_to_merge" }), {})).toBe(true);
  expect(responded(arow({}), { u: { head: "h", reason: "x", at: "t" } })).toBe(true);
});

import { mkdtempSync, writeFileSync as wf, mkdirSync as md } from "node:fs";
import { tmpdir } from "node:os";
import { join as pj } from "node:path";
import { CLOSE, HOLD, RETRY, decide, pendingDecisions, readDecisions, readDispatched } from "./authored-prs.ts";

test("decide releases the head and rejects stale answers", () => {
  const dir = mkdtempSync(pj(tmpdir(), "dec-"));
  const ledger = pj(dir, "authored_prs");
  md(pj(dir, "logs"));
  store.setMap(pj(dir, "authored_dispatched"), { u: { head: "h", reason: "A or B?", at: "2026-01-01T00:00:00Z", options: ["A", "B"] } });
  const row = arow({ url: "u", head_sha: "h" });
  expect(pendingDecisions([row], readDispatched(ledger), {}, true)[0].options).toEqual(["A", "B", RETRY, CLOSE, HOLD]);
  expect(pendingDecisions([row], readDispatched(ledger), {}, false)[0].options).toEqual(["A", "B", RETRY, HOLD]);
  expect(() => decide(ledger, "u", "old", "A")).toThrow();
  expect(() => decide(ledger, "u", "h", "C")).toThrow();
  store.setRows(ledger, [row]);
  decide(ledger, "u", "h", "A");
  expect(readDispatched(ledger).u).toBeUndefined();
  expect(store.rows<any>(pj(dir, "authored_decisions"))).toMatchObject([{ url: "u", asked_at: "2026-01-01T00:00:00Z" }]);
  expect(authoredTargets([row], readDispatched(ledger), readDecisions(ledger))[0].updated).toContain(readDecisions(ledger).u.at);
});

test("decide accepts free-text answers only when marked custom", () => {
  const dir = mkdtempSync(pj(tmpdir(), "dec-"));
  const ledger = pj(dir, "authored_prs");
  md(pj(dir, "logs"));
  store.setMap(pj(dir, "authored_dispatched"), { u: { head: "h", reason: "q", at: "t" } });
  expect(() => decide(ledger, "u", "h", "free text")).toThrow();
  expect(() => decide(ledger, "u", "h", "  ", true)).toThrow();
  expect(decide(ledger, "u", "h", " free text ", true).choice).toBe("free text");
});

test("empty sync is trusted only when the org is readable", () => {
  expect(() => assertOrgReadable({ data: { organization: { repositories: { nodes: [{ nameWithOwner: "o/r" }] } } } })).not.toThrow();
  expect(() => assertOrgReadable({ errors: [{ message: "Resource protected by organization SAML enforcement." }] })).toThrow(/SAML/);
  expect(() => assertOrgReadable({ data: { organization: { repositories: { nodes: [] } } } })).toThrow(/not readable/);
  expect(() => assertOrgReadable({ data: { organization: null } })).toThrow(/not readable/);
});

test("stackPlan merges stacked PRs only together from the top", () => {
  const pr = (n: number, base: string, head: string, reason = "mergeable") =>
    ({ url: `u${n}`, repository: "o/r", pr_number: n, base_ref: base, head_ref: head, default_branch: "main", reason, head_sha: "s" }) as AuthoredRow;
  const a = pr(1, "main", "a"), b = pr(2, "a", "b"), c = pr(3, "b", "c");
  const all = [a, b, c];
  expect(stackPlan(pr(9, "main", "x"), [pr(9, "main", "x")])).toEqual({ kind: "single" });
  expect(stackPlan(a, all).kind).toBe("skip");
  const fork = [a, b, pr(4, "a", "d")];
  expect(stackPlan(a, fork)).toEqual({ kind: "single" });
  expect(stackPlan(a, [...all, pr(4, "b", "d")])).toEqual({ kind: "single" });
  for (const member of fork.slice(1)) expect(stackPlan(member, fork)).toMatchObject({ kind: "skip", reason: "stack branches (not linear)" });
  expect(stackPlan(b, all).kind).toBe("skip");
  expect(stackPlan(c, all)).toEqual({ kind: "stack", top: c, members: [a, b, c] });
  expect(stackPlan(c, [{ ...a, changed_files: 0 }, b, c]).kind).toBe("skip");
  const notReady = [a, pr(2, "a", "b", "waiting_ci"), c];
  expect(stackPlan(c, notReady)).toMatchObject({ kind: "skip", reason: expect.stringContaining("#2:waiting_ci") });
  expect(stackPlan(pr(5, "feature", "y"), [pr(5, "feature", "y")]).kind).toBe("skip");
  expect(stackPlan(c, [...all, pr(4, "b", "d")])).toMatchObject({ kind: "skip", reason: "stack branches (not linear)" });
  expect(stackPlan({ ...a, base_ref: undefined }, [a]).kind).toBe("skip");
});

test("legacy attempt-limit notices do not hold an authored PR or mask real questions", () => {
  const dir = mkdtempSync(pj(tmpdir(), "esc-"));
  const ledger = pj(dir, "authored_prs");
  const row = arow({ reason: "ci_failed" });
  const notice = { head: "h", at: "t", reason: "自動対応を3回試しましたが ci_failed が解消しません。どうしますか？", options: ["手元で対応する"] };
  store.setMap(pj(dir, "authored_dispatched"), { u: notice, other: { ...notice, reason: "本人の認証" } });
  const questions = readDispatched(ledger);
  expect(isDispatched(arow({ url: "other" }), questions)).toBe(true);
  expect(authoredTargets([row], questions)).toHaveLength(1);
  expect(pendingDecisions([row], questions, {})).toEqual([]);
});

import { readAuthored, writeAuthored } from "./authored-prs.ts";
test("sync writes are visible to merge's ledger read even after the store holds an older copy", () => {
  const path = pj(mkdtempSync(pj(tmpdir(), "auth-")), "authored_prs");
  writeAuthored(path, [{ url: "u1" } as AuthoredRow]);
  writeAuthored(path, [{ url: "u1" } as AuthoredRow, { url: "u2" } as AuthoredRow]);
  expect(readAuthored(path).map((r) => r.url)).toEqual(["u1", "u2"]);
});

test("adminEligible / admin mergeCheck", () => {
  const now = Date.parse("2026-11-30T12:00:00Z");
  const live = { url: "u", number: 1, title: "t", isDraft: false, state: "OPEN", headRefOid: "a", author: { login: "me" }, repository: { nameWithOwner: "o/r" }, mergeable: "MERGEABLE", mergeStateStatus: "BLOCKED", reviewDecision: "REVIEW_REQUIRED", updatedAt: "2026-11-30T00:00:00Z", commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] } };
  const row = toRow(live, "");
  expect(adminEligible(live, 6, now)).toBe(true);
  expect(adminEligible(row, 6, now)).toBe(true);
  expect(adminEligible(live, undefined, now)).toBe(false);
  expect(adminEligible(live, 24, now)).toBe(false);
  expect(adminEligible({ ...live, commits: { nodes: [{ commit: { statusCheckRollup: { state: "PENDING" } } }] } }, 6, now)).toBe(false);
  expect(adminEligible({ ...live, reviewDecision: "CHANGES_REQUESTED" }, 6, now)).toBe(false);
  expect(adminEligible({ ...live, mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" }, 6, now)).toBe(false);
  expect(mergeCheck(row, live, "me", "SQUASH", 6, now)).toEqual({ ok: true, method: "--squash", now: true, admin: true });
  expect(mergeCheck(row, live, "me", "SQUASH", undefined, now).ok).toBe(true);
  expect(mergeCheck(row, live, "other", "SQUASH", 6, now).ok).toBe(false);
});

test("a dispatch never parks a conflicting PR", () => {
  const live = { url: "u", number: 1, title: "t", isDraft: false, state: "OPEN", headRefOid: "a", author: { login: "me" }, repository: { nameWithOwner: "o/r" }, mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" };
  const row = toRow(live, "");
  const d = { u: { head: "a", reason: "r", at: "", options: [] } } as any;
  expect(isDispatched(row, d)).toBe(false);
  expect(isDispatched({ ...row, reason: "ci_failed" }, d)).toBe(true);
});

test("legacy SHA acceptances apply only to their original head", () => {
  const live = { url: "u", number: 1, title: "t", isDraft: false, state: "OPEN", headRefOid: "a", author: { login: "me" }, repository: { nameWithOwner: "o/r" }, mergeable: "MERGEABLE", mergeStateStatus: "BLOCKED", reviewDecision: "REVIEW_REQUIRED", commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE" } } }] } };
  expect(toRow(live, "").reason).toBe("ci_failed");
  expect(toRow(live, "", { u: "a" }).reason).not.toBe("ci_failed");
  expect(toRow({ ...live, headRefOid: "b" }, "", { u: "a" }).reason).toBe("ci_failed");
});

import { activityKey, park, readParked, readCiSuppressed, suppressCi } from "./authored-prs.ts";

const infra = { __typename: "CheckRun", id: "run1", name: "infra", status: "COMPLETED", conclusion: "FAILURE", completedAt: "t1" };
const unit = { __typename: "StatusContext", id: "status2", context: "unit", state: "ERROR", createdAt: "t2" };
const failedPr = (nodes: object[], totalCount = nodes.length) => ({
  ...base, url: "u", headRefOid: "h", repository: { nameWithOwner: "o/r" }, reviewDecision: "APPROVED",
  latestReviews: { nodes: [{ author: { login: "peer" }, state: "APPROVED", authorCanPushToRepository: true }] },
  commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE", contexts: { nodes, totalCount } } } }] },
});

test("suppress-ci binds only diagnosed failures to the check, execution and head", () => {
  const ledger = pj(mkdtempSync(pj(tmpdir(), "ci-suppress-")), "authored_prs");
  const row = toRow(failedPr([infra, unit]), "");
  store.setRows(ledger, [row]);
  expect(() => suppressCi(ledger, "u", "other", "not current")).toThrow("stale");
  expect(() => suppressCi(ledger, "u", "run1@t1", " ")).toThrow("--reason");
  suppressCi(ledger, "u", "run1@t1", "runner outage");
  const accepted = readCiSuppressed(ledger);
  expect(accepted.u).toMatchObject({ head: "h", failures: [{ id: "run1@t1", name: "infra", reason: "runner outage" }] });
  const only = toRow(failedPr([infra]), "", accepted);
  expect(only.reason).toBe("blocked");
  expect(only.checks).toBe("FAILURE");
  expect(authoredTargets([only], {})).toHaveLength(0);
  for (const live of [
    failedPr([infra, unit]), failedPr([{ ...infra, id: "run2" }]), failedPr([{ ...infra, name: "lint" }]),
    failedPr([{ ...infra, completedAt: "later" }]), failedPr([{ ...infra, id: undefined }]),
    { ...failedPr([infra]), headRefOid: "other" }, failedPr([infra], 101),
  ]) {
    const fresh = toRow(live, "", accepted);
    expect(fresh.reason).toBe("ci_failed");
    expect(authoredTargets([fresh], {})).toHaveLength(1);
  }
  suppressCi(ledger, "u", "status2@t2", "also fails on base");
  expect(toRow(failedPr([infra, unit]), "", readCiSuppressed(ledger)).reason).toBe("blocked");
  expect(toRow(failedPr([infra, { ...unit, state: "PENDING" }]), "", accepted).reason).toBe("waiting_ci");
});

test("a new failure changes the job key and ends an automatic park, preserving a human hold", () => {
  const ledger = pj(mkdtempSync(pj(tmpdir(), "ci-park-")), "authored_prs");
  const first = toRow(failedPr([infra]), "");
  const next = toRow(failedPr([infra, unit]), "");
  expect(activityKey(next)).toBe(activityKey(toRow(failedPr([unit, infra]), "")));
  expect(authoredTargets([first], {})[0]?.updated).not.toBe(authoredTargets([next], {})[0]?.updated);
  store.setRows(ledger, [first]);
  park(ledger, "u", "waits: infra");
  expect(authoredTargets([next], {}, {}, readParked(ledger))).toHaveLength(1);
  park(ledger, "u", "Hold: owner decision", true);
  expect(authoredTargets([next], {}, {}, readParked(ledger))).toHaveLength(0);
});

test("legacy CI records do not trigger a mass restart", () => {
  const rows = Array.from({ length: 100 }, (_, i) => {
    const url = "pr" + i;
    return toRow({ ...failedPr([infra]), url }, "", { [url]: "h" });
  });
  expect(authoredTargets(rows, {})).toEqual([]);
});
test("park holds the head without a question until a push or new reviewer activity", () => {
  const dir = mkdtempSync(pj(tmpdir(), "park-"));
  const ledger = pj(dir, "authored_prs");
  md(pj(dir, "logs"));
  const row = arow({ url: "u", head_sha: "h", reason: "ci_failed" });
  store.setRows(ledger, [row]);
  store.setMap(pj(dir, "authored_dispatched"), { u: { head: "h", reason: "q", at: "t" } });
  expect(() => park(ledger, "u", " ")).toThrow("--note");
  expect(park(ledger, "u", "承認待ち").activity).toBe(activityKey(row));
  const p = readParked(ledger);
  expect(readDispatched(ledger).u).toBeUndefined();
  expect(authoredTargets([row], {}, {}, p)).toHaveLength(0);
  expect(responded(row, {}, p)).toBe(true);
  expect(authoredTargets([{ ...row, head_sha: "h2" }], {}, {}, p)).toHaveLength(1);
  expect(authoredTargets([{ ...row, responded_reviewers: ["r"] }], {}, {}, p)).toHaveLength(1);
});

test("hold parks the head and drops the question", () => {
  const dir = mkdtempSync(pj(tmpdir(), "hold-"));
  const ledger = pj(dir, "authored_prs");
  md(pj(dir, "logs"));
  const row = arow({ url: "u", head_sha: "h" });
  store.setRows(ledger, [row]);
  store.setMap(pj(dir, "authored_dispatched"), { u: { head: "h", reason: "wait?", at: "2026-01-01T00:00:00Z" } });
  decide(ledger, "u", "h", HOLD);
  expect(pendingDecisions([row], readDispatched(ledger), readDecisions(ledger))).toEqual([]);
  expect(readParked(ledger).u?.note).toBe("Hold: wait?");
  expect(authoredTargets([row], readDispatched(ledger), readDecisions(ledger), readParked(ledger))).toEqual([]);
});

import { fetchAll, mergePartial } from "./authored-prs.ts";
const page = (urls: string[], next: boolean) => ({ data: { search: { nodes: urls.map((url) => ({ url })), pageInfo: { hasNextPage: next, endCursor: "c" } } } });
test("partial sync: a failed later page keeps the pages already read", () => {
  let i = 0;
  const r = fetchAll(() => {
    if (i++ === 0) return page(["a"], true);
    throw new Error("gh: HTTP 502");
  });
  expect(r.nodes.map((n) => n.url)).toEqual(["a"]);
  expect(r.error).toContain("502");
});
test("partial sync: a failed first page still throws", () => {
  expect(() => fetchAll(() => { throw new Error("gh: HTTP 502"); })).toThrow("502");
});
test("partial sync: fresh rows replace stale ones and unread rows are kept", () => {
  const row = (url: string, reason: string) => ({ url, reason }) as unknown as AuthoredRow;
  const out = mergePartial([row("b", "mergeable")], [row("a", "blocked"), row("b", "blocked")]);
  expect(out.map((r) => `${r.url}:${r.reason}`)).toEqual(["a:blocked", "b:mergeable"]);
});

import { checksState } from "./authored-prs.ts";
test("checksState: approval-gated checks never fail a PR before review", () => {
  const run = (name: string, conclusion: string) => ({ __typename: "CheckRun", name, status: "COMPLETED", conclusion });
  const rollup = (nodes: any[]) => ({ state: "FAILURE", contexts: { nodes } });
  const gated = ["gated-a", "gated-b"];
  expect(checksState(rollup([run("test", "SUCCESS"), run("gated-a", "FAILURE"), run("gated-b", "FAILURE")]), gated)).toBe("SUCCESS");
  expect(checksState(rollup([run("test", "FAILURE"), run("gated-b", "FAILURE")]), gated)).toBe("FAILURE");
  expect(checksState(rollup([{ __typename: "CheckRun", name: "test", status: "IN_PROGRESS" }]))).toBe("PENDING");
  expect(checksState({ state: "ERROR" })).toBe("ERROR");
  expect(checksState(null)).toBe(null);
});

import { parkEnded } from "./authored-prs.ts";
const DAY = 86_400_000;
test("a park ends at its follow-up time with a new job key, and backs off when parked again", () => {
  const ledger = pj(mkdtempSync(pj(tmpdir(), "park-due-")), "authored_prs");
  const row = arow({ url: "u", head_sha: "h" });
  store.setRows(ledger, [row]);
  const wait = (k: { at: string; follow_up_at?: string | null }) => Math.round((Date.parse(k.follow_up_at!) - Date.parse(k.at)) / DAY);
  const first = park(ledger, "u", "waits: approval");
  expect(wait(first)).toBe(2);
  expect(wait(park(ledger, "u", "waits: approval"))).toBe(2);
  const due = { u: { ...first, follow_up_at: new Date(Date.now() - 1).toISOString() } };
  store.setMap(pj(ledger, "../authored_parked"), due);
  expect(responded(row, {}, due)).toBe(false);
  expect(authoredTargets([row], {}, {}, due)[0]!.updated).not.toBe(authoredTargets([row], {})[0]!.updated);
  expect(wait(park(ledger, "u", "waits: approval"))).toBe(4);
  const afterComment = { ...row, commented_at: new Date(Date.now() + 10).toISOString() };
  store.setRows(ledger, [afterComment]);
  expect(wait(park(ledger, "u", "waits: approval"))).toBe(2);
});

test("a signing retry parks locally and returns to the queue without a question", () => {
  const path = pj(mkdtempSync(pj(tmpdir(), "signing-")), "authored_prs");
  const row = arow({});
  writeAuthored(path, [row]);
  const jobs = () => queuePlan({}, authoredTargets(readAuthored(path), readDispatched(path), {}, readParked(path))
    .map(t => ({ ...t, kind: "authored" as const })), Date.now(), () => false).start;
  expect(jobs()).toHaveLength(1);
  const wait = park(path, "u", "retry: signing");
  expect(Date.parse(wait.follow_up_at!) - Date.parse(wait.at)).toBe(3_600_000);
  expect(jobs()).toEqual([]);
  expect(readDispatched(path)).toEqual({});
  try {
    setSystemTime(new Date(wait.follow_up_at!));
    expect(jobs()).toHaveLength(1);
    const again = park(path, "u", "retry: signing");
    expect(Date.parse(again.follow_up_at!) - Date.parse(again.at)).toBe(3_600_000);
    park(path, "u", "waits: approval");
    expect(jobs()).toEqual([]);
  } finally { setSystemTime(); }
});

test("parks without a follow-up time fall due from when they were set, except a human's Hold", () => {
  const row = arow({ url: "u", head_sha: "h" });
  const old = { head: "h", activity: activityKey(row), at: new Date(Date.now() - 14 * DAY).toISOString() };
  expect(parkEnded(row, { u: { ...old, note: "waits: approval" } })?.by).toBe("due");
  expect(parkEnded(row, { u: { ...old, note: "Hold: q" } })).toBeNull();
});

test("a human comment after the park ends it and jumps the run brakes", () => {
  const at = new Date().toISOString();
  const row = arow({ url: "u", head_sha: "h", commented_at: new Date(Date.now() - DAY).toISOString() });
  const p = { u: { head: "h", activity: activityKey(row), note: "Hold: q", at, follow_up_at: null } };
  expect(authoredTargets([row], {}, {}, p)).toEqual([]);
  const t = authoredTargets([{ ...row, commented_at: new Date(Date.now() + 1000).toISOString() }], {}, {}, p);
  expect(t).toHaveLength(1);
  expect(t[0]!.trigger).not.toBe(authoredTargets([row], {})[0]!.trigger);
});

const heldPr = (contexts: any, over: any = {}) => ({
  url: "u", number: 1, title: "t", isDraft: false, state: "OPEN", headRefOid: "a", author: { login: "me" }, repository: { nameWithOwner: "o/r" }, mergeable: "MERGEABLE", mergeStateStatus: "BLOCKED",
  reviewRequests: { nodes: [{ requestedReviewer: { __typename: "User", login: "a" } }] }, commits: { nodes: [{ commit: { statusCheckRollup: { state: "PENDING", contexts } } }] }, ...over,
});
const run = (status: string, conclusion: string | null = null) => ({ __typename: "CheckRun", name: "deploy-approval", status, conclusion });
test("a run held for approval is the author's to ask about; one that is running is not", () => {
  expect(toRow(heldPr({ nodes: [run("WAITING")] }), "")).toMatchObject({ reason: "waiting_ci", status: "mine_changes_requested", awaiting_approval: ["deploy-approval"] });
  expect(toRow(heldPr({ nodes: [run("IN_PROGRESS")] }), "")).toMatchObject({ reason: "waiting_ci", status: "mine_review_requested" });
});

test("toRow keeps the latest comment by another human only", () => {
  const c = (login: string, createdAt: string, __typename = "User") => ({ createdAt, author: { login, __typename } });
  const nodes = [c("a", "2026-01-01T00:00:00Z"), c("me", "2026-01-02T00:00:00Z"), c("ci", "2026-01-03T00:00:00Z", "Bot"), c("Talbot", "2026-01-04T00:00:00Z"), c("coderabbitai", "2026-01-05T00:00:00Z")];
  expect(toRow(heldPr({ nodes: [] }, { comments: { nodes } }), "").commented_at).toBe("2026-01-04T00:00:00Z");
});

test("checks past the first page keep GitHub's rollup from being read as green", () => {
  expect(toRow(heldPr({ totalCount: 2, nodes: [run("COMPLETED", "SUCCESS")] }), "").checks).toBe("PENDING");
});

test("a human review or comment after the question reopens the PR for a worker", () => {
  const at = "2026-01-02T00:00:00Z", later = "2026-01-03T00:00:00Z";
  const review = (over: any = {}) => ({ state: "COMMENTED", submittedAt: later, comments: { totalCount: 0 }, author: { __typename: "User", login: "alice" }, ...over });
  const live = (...reviews: any[]) => toRow({ url: "u", number: 1, title: "t", isDraft: false, headRefOid: "h", author: { login: "me" }, repository: { nameWithOwner: "o/r" }, mergeable: "MERGEABLE", mergeStateStatus: "BLOCKED", latestReviews: { nodes: reviews }, commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE" } } }] } }, later);
  const d = { u: { head: "h", reason: "q", at } };
  const row = live(review());
  expect(row.reason).toBe("ci_failed");
  const [t] = authoredTargets([row], d);
  expect(t!.updated).toContain(later);
  expect(t!.trigger).toContain(later);
  expect(responded(row, d)).toBe(false);
  expect(pendingDecisions([row], d, {})).toEqual([]);
  // Asking again after the review holds it once more.
  expect(authoredTargets([row], { u: { ...d.u, at: "2026-01-04T00:00:00Z" } })).toEqual([]);
  for (const r of [review({ submittedAt: "2026-01-01T00:00:00Z" }), review({ author: { __typename: "Bot", login: "ci" } }), review({ author: { __typename: "User", login: "me" } }), review({ state: "APPROVED" })])
    expect(authoredTargets([live(r)], d)).toEqual([]);
  expect(authoredTargets([live(review({ state: "APPROVED", body: "  " }))], d)).toEqual([]);
  expect(authoredTargets([live(review({ state: "APPROVED", body: "Fixed in the new revision." }))], d)).toHaveLength(1);
  expect(authoredTargets([live(review({ state: "APPROVED", comments: { totalCount: 1 } }))], d)).toHaveLength(1);
});

test("a same-second comment needs a new identity to end a Hold or question", () => {
  const at = "2026-12-23T04:00:00.780Z", commented_at = "2026-12-23T04:00:00Z";
  const row = arow({ commented_at, comment_ids: ["before"] });
  const wait = { head: "h", at, note: "Hold: q", reason: "q", activity: "", follow_up_at: null };
  for (const prior of [wait, { ...wait, comment_ids: ["before"] }]) {
    expect(humanHold(row, { u: prior })).toBe(true);
    expect(isDispatched(row, { u: prior })).toBe(true);
    expect(authoredTargets([row], { u: prior })).toEqual([]);
  }
  const marked = { u: { ...wait, comment_ids: ["before"] } };
  const reply = { ...row, comment_ids: ["before", "new"] };
  expect(humanHold(reply, marked)).toBe(false);
  expect(isDispatched(reply, marked)).toBe(false);
  expect(authoredTargets([reply], marked)[0]?.trigger).toContain("new");
  expect(humanHold({ ...row, commented_at: "2026-12-23T04:00:00.781Z" }, marked)).toBe(false);
  expect(humanHold({ ...row, commented_at: "2026-12-23T13:00:00.780+09:00" }, marked)).toBe(true);
});

test("a park outlives GitHub recomputing the conflict on the same head", () => {
  const live = (mergeable: string, mergeStateStatus: string, headRefOid = "a") => ({ url: "u", number: 1, title: "t", isDraft: false, headRefOid, author: { login: "me" }, repository: { nameWithOwner: "o/r" }, mergeable, mergeStateStatus });
  const prev = toRow(live("CONFLICTING", "DIRTY"), "");
  expect(toRow(keepConflict(live("UNKNOWN", "UNKNOWN"), prev), "").reason).toBe("conflicting");
  expect(toRow(keepConflict(live("UNKNOWN", "UNKNOWN", "b"), prev), "").reason).not.toBe("conflicting");
  expect(toRow(keepConflict(live("MERGEABLE", "CLEAN"), prev), "").reason).toBe("mergeable");
});

import { reRequest, workerPark } from "./authored-prs.ts";
test("an answered review goes back to its reviewer before a worker may wait for approval", () => {
  const path = pj(mkdtempSync(pj(tmpdir(), "rereq-")), "authored_prs");
  const url = "https://github.com/acme/app/pull/1";
  const by = (login: string, state: string) => ({ state, submittedAt: "2026-01-01T00:00:00Z", comments: { totalCount: 0 }, author: { __typename: "User", login } });
  const requested: string[] = [], posts: string[][] = [];
  const live = () => ({ url, number: 1, title: "t", isDraft: false, state: "OPEN", headRefOid: "h", author: { login: "me" }, repository: { nameWithOwner: "acme/app" }, mergeable: "MERGEABLE", mergeStateStatus: "BLOCKED",
    latestReviews: { nodes: [by("alice", "COMMENTED"), by("bob", "APPROVED")] }, reviewRequests: { nodes: requested.map((login) => ({ requestedReviewer: { __typename: "User", login } })) } });
  const run = (a: string[]) => {
    if (a[1] === "graphql") return JSON.stringify({ data: { repository: { pullRequest: live() } } });
    if (a[1] === "--paginate") return JSON.stringify([[], [{ event: "review_requested", requested_reviewer: { login: "alice" } }]]);
    posts.push(a);
    requested.push("alice");
    return "";
  };
  const view = () => ({ live: live(), viewer: "me", defaultMethod: "SQUASH" });
  expect(() => workerPark(path, url, "waits: approval", run)).toThrow("re-request");
  expect(readParked(path)[url]).toBeUndefined();
  for (const note of ["本番環境の承認待ち", "waits: deployment approval"])
    expect(workerPark(path, url, note, run).note).toBe(note);
  // Waiting on someone else is still a park.
  expect(workerPark(path, url, "waits: infra team to confirm the upgrade", run).head).toBe("h");
  expect(() => reRequest(path, url, run, () => ({ ...view(), viewer: "other" }))).toThrow("authored by the viewer");
  for (const history of ["[]", "broken", '[[{"event":"review_requested","requested_team":{"slug":"alice"}}]]']) {
    const volunteer = (a: string[]) => a[1] === "--paginate" ? history : run(a);
    reRequest(path, url, volunteer, view);
    expect(workerPark(path, url, "waits: approval", volunteer).head).toBe("h");
  }
  expect(posts).toEqual([]);
  const rejected = (a: string[]) => {
    if (a[1] === "-X") throw new Error("HTTP 422");
    return run(a);
  };
  reRequest(path, url, rejected, view);
  expect(workerPark(path, url, "waits: PR approval", rejected).note).toContain("failed");
  expect(responded(readAuthored(path)[0]!, {}, readParked(path))).toBe(true);
  reRequest(path, url, run, view);
  expect(posts).toEqual([["api", "-X", "POST", "repos/acme/app/pulls/1/requested_reviewers", "-f", "reviewers[]=alice"]]);
  expect(readAuthored(path)[0]).toMatchObject({ status: "mine_review_requested", pending_reviewers: ["alice"] });
  reRequest(path, url, run, view);
  expect(posts).toHaveLength(1);
  expect(workerPark(path, url, "waits: approval", run).note).toBe("waits: approval");
});

test("a run that handed its question off cannot park the PR away from the escalate runner", () => {
  const dir = mkdtempSync(pj(tmpdir(), "handoff-park-")), path = pj(dir, "authored_prs");
  const url = "https://github.com/acme/app/pull/1";
  const live = { url, number: 1, title: "t", isDraft: false, state: "OPEN", headRefOid: "h", author: { login: "me" }, repository: { nameWithOwner: "acme/app" }, mergeable: "MERGEABLE", mergeStateStatus: "BLOCKED" };
  const run = () => JSON.stringify({ data: { repository: { pullRequest: live } } });
  const env = { LEDGER_JOB: "1" };
  writeAuthored(path, [toRow(live, "")]);
  store.updateMap(pj(dir, "queue"), (q: any) => ({ ...q, [url]: { url, started_at: "2026-01-02T00:00:00Z" } }));
  store.append(pj(dir, "ai_escalations"), { url, ref: url, reason: "old", at: "2026-01-01T00:00:00Z" });
  expect(workerPark(path, url, "waits: infra", run, env).note).toBe("waits: infra");
  store.append(pj(dir, "ai_escalations"), { url, ref: url, reason: "grant", at: "2026-01-02T00:01:00Z" });
  expect(() => workerPark(path, url, "waits: grant", run, env)).toThrow("強いモデルに引き継いだ");
  expect(readParked(path)[url]!.note).toBe("waits: infra");
  expect(workerPark(path, url, "waits: grant", run, { ...env, QUEUE_ESCALATED: "1" }).note).toBe("waits: grant");
});

import { merge } from "./authored-prs.ts";
test("retry transient auto-merge failures after cooldown, using fresh mergeability and owner intent", () => {
  const dir = mkdtempSync(pj(tmpdir(), "enable-")), path = pj(dir, "authored_prs");
  const failures = pj(dir, "authored_auto_merge_failed");
  const live = { url: "u", number: 1, title: "t", isDraft: false, state: "OPEN", headRefOid: "a", author: { login: "me" },
    repository: { nameWithOwner: "o/r", defaultBranchRef: { name: "main" } }, baseRefName: "main", headRefName: "topic",
    mergeable: "MERGEABLE", mergeStateStatus: "BLOCKED" };
  writeAuthored(path, [toRow(live, "")]);
  store.setMap(failures, { u: "a" });
  let error = "timeout", extra = {};
  const writes: string[][] = [];
  const run = (args: string[]) => {
    if (args[0] === "api") return JSON.stringify({ data: { viewer: { login: "me" }, repository: { viewerDefaultMergeMethod: "SQUASH", pullRequest: { ...live, ...extra } } } });
    writes.push(args);
    if (error) throw new Error(error);
    return "";
  };
  const tick = () => merge(path, [], true, run);
  for (error of ["timeout", "Pull request is in clean status"]) {
    expect(tick()).toBe(1);
    expect(store.map(failures).u.retryAt).toBeGreaterThan(Date.now());
    expect(tick()).toBe(0);
    store.setMap(failures, { u: { head: "a", retryAt: Date.now() - 1 } });
  }
  expect(writes).toHaveLength(2);
  error = "Auto-merge is not allowed for this repository";
  expect(tick()).toBe(1);
  expect(store.map(failures).u.retryAt).toBeNull();
  tick();
  expect(writes).toHaveLength(3);
  error = "";
  live.mergeStateStatus = "CLEAN";
  writeAuthored(path, [toRow(live, "")]);
  extra = { timelineItems: { nodes: [{ __typename: "AutoMergeDisabledEvent", actor: { login: "me" } }] } };
  tick();
  extra = { headRefOid: "b" };
  tick();
  extra = {};
  expect(writes).toHaveLength(3);
  tick();
  expect(writes.at(-1)).toEqual(["pr", "merge", "u", "--squash", "--match-head-commit", "a"]);
  park(path, "u", "Hold", true);
  tick();
  expect(writes).toHaveLength(4);
});

import { closeFailure, closeIfOpen, decidePending, readHistory, resumeCloses } from "./authored-prs.ts";
test("replacing a question on the same head rejects old choices before close or save, including legacy rows", () => {
  const dir = mkdtempSync(pj(tmpdir(), "question-")), path = pj(dir, "authored_prs");
  const rows = [arow({})];
  writeAuthored(path, rows);
  const ask = (reason: string) => {
    store.setMap(pj(dir, "authored_dispatched"), { u: { head: "h", reason, at: "t" } });
    return pendingDecisions(rows, readDispatched(path), {})[0]!.question_id!;
  };
  const old = ask("first"), next = ask("second");
  let closed = 0;
  const answer = (id: string) => decidePending(path, "u", "h", id, CLOSE, false, () => closed++);
  for (const id of ["", old]) expect(() => answer(id)).toThrow("stale");
  expect(closed).toBe(0);
  expect(readDecisions(path)).toEqual({});
  expect(() => decidePending(path, "u", "h", next, CLOSE, false, () => { throw new Error("failed close"); })).toThrow("failed close");
  expect(readDecisions(path).u).toMatchObject({ question: "second", choice: CLOSE, closing: { question_id: next } });
  expect(authoredTargets(rows, {}, readDecisions(path))).toEqual([]);
  resumeCloses(path, () => { closed++; });
  expect(readHistory(path)).toHaveLength(1);
  expect(readDecisions(path).u.closing).toBeUndefined();
  expect(() => answer(next)).toThrow("stale");
  expect(closed).toBe(1);
});

test("close failures survive retries and a definitive refusal restores the question once", () => {
  const dir = mkdtempSync(pj(tmpdir(), "close-")), path = pj(dir, "authored_prs");
  const rows = [arow({})];
  writeAuthored(path, rows);
  store.setMap(pj(dir, "authored_dispatched"), { u: { head: "h", reason: "which?", at: "2026-01-01", question_id: "id", options: ["Continue"] } });
  const fail = (message: string) => () => { throw Error(message); };
  expect(() => decidePending(path, "u", "h", "id", CLOSE, false, fail("lost response"))).toThrow();
  resumeCloses(path, fail("HTTP 403 rate limit exceeded"));
  expect(readDecisions(path).u).toMatchObject({ close_failure: { attempts: 2, error: "HTTP 403 rate limit exceeded" } });
  expect(readDecisions(path).u.closing).toBeDefined();
  expect(closeFailure(rows[0], readDecisions(path))).toMatchObject({ item: "u", retrying: true, attempts: 2 });
  expect(closeFailure(arow({ head_sha: "new" }), readDecisions(path))).toBeNull();
  resumeCloses(path, fail("GraphQL: Resource not accessible by integration"));
  expect(readDecisions(path).u.closing).toBeUndefined();
  expect(closeFailure(rows[0], readDecisions(path))).toMatchObject({ attempts: 3, retrying: false, error: "GraphQL: Resource not accessible by integration" });
  const [q] = pendingDecisions(rows, readDispatched(path), readDecisions(path), true);
  expect(q!.options).toContain("Continue");
  expect(q!.question_id).not.toBe("id");
  expect(() => decidePending(path, "u", "h", "id", CLOSE, false, () => {})).toThrow("stale");
  resumeCloses(path, () => { throw Error("must not retry"); });
  decidePending(path, "u", "h", q!.question_id!, "Continue");
  expect(authoredTargets(rows, readDispatched(path), readDecisions(path))).toHaveLength(1);
  expect(readHistory(path)).toHaveLength(2);
  expect(closeFailure(rows[0], readDecisions(path))).toBeNull();
});

test("a temporary 401 keeps Close PR pending until the next successful sync", () => {
  const dir = mkdtempSync(pj(tmpdir(), "close-")), path = pj(dir, "authored_prs");
  writeAuthored(path, [arow({})]);
  store.setMap(pj(dir, "authored_dispatched"), { u: { head: "h", reason: "which?", at: "2026-01-01", question_id: "id" } });
  expect(() => decidePending(path, "u", "h", "id", CLOSE, false, () => { throw Error("HTTP 401: Bad credentials"); })).toThrow();
  expect(readDispatched(path)).toEqual({});
  expect(authoredTargets(readAuthored(path), {}, readDecisions(path))).toEqual([]);
  let attempts = 0;
  resumeCloses(path, () => { attempts++; });
  resumeCloses(path, () => { attempts++; });
  expect(attempts).toBe(1);
  expect(readDecisions(path).u.close_failure).toBeUndefined();
  expect(readHistory(path)).toHaveLength(1);
});

test("a crash after remote close is reconciled without a second write or a duplicate answer", () => {
  const dir = mkdtempSync(pj(tmpdir(), "close-")), path = pj(dir, "authored_prs");
  const row = arow({ repository: "o/r", pr_number: 1 });
  writeAuthored(path, [row]);
  store.setMap(pj(dir, "authored_dispatched"), { u: { head: "h", reason: "q", at: "t", question_id: "id" } });
  let writes = 0, state = "OPEN";
  const run = (args: string[]) => {
    expect(store.dbFor(path).inTransaction).toBe(false);
    expect(readHistory(path)).toHaveLength(1);
    if (args[0] === "api") return JSON.stringify({ data: { viewer: { login: "me" }, repository: {
      pullRequest: { url: "u", isDraft: false, headRefOid: "h", state, author: { login: "me" } } } } });
    expect(args).toEqual(["pr", "close", "u"]);
    writes++;
    state = "CLOSED";
    throw Error("lost response");
  };
  const close = (r: AuthoredRow, at: string) => {
    resumeCloses(path, () => { writes++; });
    closeIfOpen(r, at, run);
  };
  expect(() => decidePending(path, "u", "h", "id", CLOSE, false, close)).toThrow("lost response");
  expect(() => decidePending(path, "u", "h", "id", CLOSE, false, close)).toThrow("stale");
  writeAuthored(path, []);
  resumeCloses(path, close);
  resumeCloses(path, close);
  expect(writes).toBe(1);
  expect(closeFailure(row, readDecisions(path))).toBeNull();
  expect(readDecisions(path).u.closing).toBeUndefined();
  expect(readHistory(path)).toHaveLength(1);
});

test("close never repeats against an opening after the answer or a changed head", () => {
  const row = arow({ repository: "o/r", pr_number: 1 });
  for (const extra of [{ lastReopen: { nodes: [{ createdAt: "2026-12-23T04:00:01Z" }] } }, { headRefOid: "other" }, { isDraft: true }]) {
    expect(() => closeIfOpen(row, "2026-12-23T04:00:00.780Z", args => {
      expect(args[0]).toBe("api");
      return JSON.stringify({ data: { viewer: { login: "me" }, repository: {
        pullRequest: { url: "u", isDraft: false, headRefOid: "h", state: "OPEN", author: { login: "me" }, ...extra } } } });
    })).toThrow("superseded");
  }
});

test("approved PRs with a stale base or an outstanding thread return to the author", () => {
  const approved = { ...base, url: "u", number: 1, repository: { nameWithOwner: "o/r" }, headRefOid: "h",
    latestReviews: { nodes: [{ author: { login: "a" }, state: "APPROVED", authorCanPushToRepository: true }] } };
  const pages = { nodes: [{ isResolved: true }], pageInfo: { hasNextPage: true, endCursor: "c" } };
  const live = withThreadBlocker({ ...approved, reviewThreads: pages }, () => JSON.stringify({ data: { repository: {
    pullRequest: { headRefOid: "h", reviewThreads: { nodes: [{ id: "t", isResolved: false }] } } } } }));
  const row = toRow(live, "");
  expect(row).toMatchObject({ reason: "unresolved_threads", unresolved_thread: "t", status: "mine_changes_requested" });
  expect(authoredTargets([row], {})).toHaveLength(1);
  expect(toRow({ ...approved, mergeStateStatus: "BEHIND" }, "")).toMatchObject({ reason: "behind", status: "mine_changes_requested" });
  for (const old of [approved, { ...approved, reviewThreads: { nodes: [{ isResolved: true }] } }])
    expect(toRow(old, "")).toMatchObject({ reason: "blocked", status: "mine_review_requested" });
  expect(toRow({ ...live, mergeStateStatus: "CLEAN" }, "").reason).toBe("mergeable");
});

import { humanHold } from "./authored-prs.ts";
import { noticeKey, record } from "./decide-gh.ts";

test.each([true, false])("Hold survives CI, reviewer list and time changes (legacy=%s)", (legacy) => {
  const dir = mkdtempSync(pj(tmpdir(), "hold-")), path = pj(dir, "authored_prs");
  writeAuthored(path, [arow({})]);
  const held = park(path, "u", "Hold: wait", true);
  if (legacy) store.setMap(pj(dir, "authored_parked"), { u: { ...held, follow_up_at: undefined } });
  for (const reason of ["mergeable", "ci_failed", "conflicting", "waiting_ci"] as const) {
    const row = arow({ reason, pending_reviewers: ["new"] });
    expect(humanHold(row, readParked(path))).toBe(true);
    expect(authoredTargets([row], {}, {}, readParked(path))).toEqual([]);
    expect(parkEnded(row, readParked(path), Number.MAX_SAFE_INTEGER)).toBeNull();
  }
  expect(park(path, "u", "worker retry").note).toBe(held.note);
  for (const row of [arow({ head_sha: "new" }), arow({ commented_at: "2999-01-01" })])
    expect(humanHold(row, readParked(path))).toBe(false);
});

test.each([true, false])("notice close validates the current generation and preserves failed intent (legacy=%s)", (legacy) => {
  const dir = mkdtempSync(pj(tmpdir(), "notice-")), path = pj(dir, "authored_prs");
  writeAuthored(path, [arow({})]);
  const ask = (reason: string) => {
    store.setMap(pj(dir, "authored_dispatched"), { u: { head: "h", reason, at: "t", question_id: legacy ? undefined : reason } });
    const q = pendingDecisions(readAuthored(path), readDispatched(path), {})[0]!;
    return { ...q, kind: "authored" as const, ref: "u", question_id: q.question_id!, key: noticeKey("authored", "u", q.question_id!) };
  };
  const old = ask("a"), current = ask("b");
  let closes = 0;
  const submit = (q: typeof old) => record(q, CLOSE, false, path, undefined, () => { closes++; });
  expect(old.key).not.toBe(current.key);
  expect(() => submit(old)).toThrow("stale");
  expect(() => submit({ ...current, key: "authored:u" })).toThrow("stale");
  expect(() => record(current, CLOSE, false, path, undefined, () => { throw Error("failed"); })).toThrow("failed");
  expect(readDecisions(path).u).toMatchObject({ choice: CLOSE, closing: { question_id: current.question_id } });
  resumeCloses(path, () => { closes++; });
  expect(() => submit(current)).toThrow("stale");
  expect(closes).toBe(1);
});

import { retryEnable } from "./authored-prs.ts";
test("configuration and permission recovery invalidates a denial, including old receipts", () => {
  const row = arow({});
  for (const access of [undefined, "false:WRITE", "true:READ"]) {
    const denial = JSON.parse(JSON.stringify({ head: "h", retryAt: null, access }));
    expect(retryEnable(row, denial, "false:WRITE")).toBe(false);
    expect(retryEnable(row, denial, "true:READ")).toBe(false);
    expect(retryEnable(row, denial, "true:WRITE")).toBe(true);
  }
  expect(retryEnable(row, { head: "h", retryAt: null, access: "true:WRITE", checkedAt: Date.now() }, "true:WRITE")).toBe(false);
});

test("a diagnosed execution wakes once at the follow-up and survives a reload", () => {
  const at = Date.parse("2026-01-01T00:00:00Z");
  const live = failedPr([{ ...infra, completedAt: new Date(at).toISOString() }]);
  const first = toRow(live, "");
  for (const recheckAt of [undefined, at + 1000]) {
    const sup = JSON.parse(JSON.stringify({ u: { head: "h", failures: [{ ...first.ci_failures![0], reason: "network", recheckAt }] } }));
    const due = recheckAt ?? at + 2 * 86400000;
    const jobs = (t: number) => authoredTargets([toRow(live, new Date(t).toISOString(), sup)], {});
    expect(jobs(due - 1)).toEqual([]);
    expect(jobs(due)[0]?.trigger).not.toBe(authoredTargets([first], {})[0]?.trigger);
    expect(jobs(due)).toHaveLength(1);
    expect(jobs(due + 10000)).toEqual(jobs(due));
  }
});

test("only the default-branch root of a fork lands, pinned to its own head after protection clears", () => {
  const path = pj(mkdtempSync(pj(tmpdir(), "root-")), "authored_prs");
  const pr = (n: number, base: string, head: string) => ({ url: "u" + n, number: n, title: "t", isDraft: false, state: "OPEN",
    headRefOid: "sha" + n, baseRefName: base, headRefName: head, author: { login: "me" }, mergeable: "MERGEABLE",
    repository: { nameWithOwner: "o/r", defaultBranchRef: { name: "main" } }, mergeStateStatus: "CLEAN" });
  const root = pr(1, "main", "a");
  const writes: string[][] = [];
  const tick = (extra: object) => merge(path, [], true, (args) => {
    if (args[0] !== "api") { writes.push(args); return ""; }
    expect(args).toContain("n=1");
    return JSON.stringify({ data: { viewer: { login: "me" }, repository: { viewerDefaultMergeMethod: "SQUASH", pullRequest: { ...root, ...extra } } } });
  });
  for (const base of ["a", "b"]) {
    writeAuthored(path, [root, pr(2, "a", "b"), pr(3, base, "c"), pr(4, base, "d")].map((r) => toRow(r, "")));
    writes.length = 0;
    for (const change of [{ reviewDecision: "REVIEW_REQUIRED" }, { mergeStateStatus: "BLOCKED" }, { baseRefName: "other" }, { headRefOid: "new" }]) tick(change);
    expect(writes).toHaveLength(0);
    tick({});
    expect(writes).toEqual([["pr", "merge", "u1", "--squash", "--match-head-commit", "sha1"]]);
  }

});

test("an additional reviewer does not hide work after an approval", () => {
  const reviewers = rv(["other"], [["owner", "APPROVED"]]);
  expect(classify({ ...base, mergeStateStatus: "BEHIND" }, reviewers)).toBe("behind");
  expect(classify({ ...base, unresolvedThreads: true }, reviewers)).toBe("unresolved_threads");
  expect(classify(base, reviewers)).toBe("review_requested");
});

import { plan as queuePlan } from "./queue.ts";

test.each(["Hold", "question"])("finds a reply pushed out of the first page during %s and starts once", kind => {
  const root = mkdtempSync(pj(tmpdir(), "reply-")), path = pj(root, "authored_prs");
  const url = "https://github.com/acme/app/pull/1", at = "2026-01-01T00:00:00Z";
  const bot = { createdAt: "2026-01-03T00:00:00Z", author: { __typename: "Bot", login: "ci" } };
  const live = { ...base, url, state: "OPEN", headRefOid: "h", number: 1, repository: { nameWithOwner: "acme/app" }, author: { login: "me" },
    comments: { pageInfo: { hasPreviousPage: true, startCursor: "older" }, nodes: Array(20).fill(bot) } };
  const wait = { head: "h", at, reason: "q", follow_up_at: null, note: "Hold", comment_ids: [] };
  store.setMap(pj(root, kind === "Hold" ? "authored_parked" : "authored_dispatched"), { [url]: wait });
  const starts = () => queuePlan({}, authoredTargets(readAuthored(path), readDispatched(path), {}, readParked(path))
    .map(t => ({ ...t, kind: "authored" as const })), Date.now(), () => false).start;
  let calls = 0;
  const run = (args: string[]) => {
    calls++;
    const prior = { ...bot, id: "human", createdAt: "2026-01-02T00:00:00Z", author: { __typename: "User", login: "robot-bot" } };
    const pr = args.includes("cursor=older") ? { headRefOid: "h", comments: { nodes: [prior], pageInfo: { hasPreviousPage: true, startCursor: "stop" } } } : live;
    return JSON.stringify({ data: { repository: { pullRequest: pr } } });
  };
  expect(check(path, url, true, run)).toBe(1);
  expect(calls).toBe(2);
  expect(starts()).toHaveLength(1);
  expect(check(path, url, false, run)).toBe(START_AUTHORED);
  park(path, url, "wait", true);
  expect(check(path, url, true, run)).toBe(0);
  expect(starts()).toEqual([]);
});

test("Hold snapshots a human comment behind twenty bots in the same second", () => {
  const root = mkdtempSync(pj(tmpdir(), "reply-split-")), path = pj(root, "authored_prs");
  const url = "https://github.com/acme/app/pull/1";
  const at = "2026-01-01T00:00:00Z";
  setSystemTime(new Date(at));
  try {
    const bot = { createdAt: at, author: { __typename: "Bot", login: "ci" } };
    const comments = [{ id: "before", createdAt: at, author: { __typename: "User", login: "alice" } }];
    const run = (args: string[]) => JSON.stringify({ data: { repository: { pullRequest: {
      ...base, url, state: "OPEN", headRefOid: "h", number: 1, repository: { nameWithOwner: "acme/app" }, author: { login: "me" },
      comments: args.includes("cursor=older") ? { nodes: comments, pageInfo: { hasPreviousPage: false } }
        : { nodes: Array(20).fill(bot), pageInfo: { hasPreviousPage: true, startCursor: "older" } },
    } } } });
    expect(check(path, url, false, run)).toBe(START_AUTHORED);
    park(path, url, "Hold", true);
    expect(check(path, url, false, run)).toBe(0);
    expect(authoredTargets(readAuthored(path), {}, {}, readParked(path))).toEqual([]);
    comments.push({ ...comments[0]!, id: "after" });
    expect(check(path, url, false, run)).toBe(START_AUTHORED);
    expect(authoredTargets(readAuthored(path), {}, {}, readParked(path))).toHaveLength(1);
  } finally { setSystemTime(); }
});

test("a configured User account cannot answer a question by comment or review", () => {
  const author = { __typename: "User", login: "Automation" }, at = "2026-01-02T00:00:00Z";
  const live = { ...base, url: "u", headRefOid: "h", repository: { nameWithOwner: "acme/app" },
    comments: { nodes: [{ author, createdAt: at }] }, latestReviews: { nodes: [{ author, state: "COMMENTED", submittedAt: at }] } };
  expect(toRow(live, "").commented_at).toBe(at);
  expect(toRow(live, "", {}, new Set(["automation"])).commented_at).toBeUndefined();
});

test("comment pagination stops at the wait second, checks split IDs and rejects a changed head", () => {
  const root = mkdtempSync(pj(tmpdir(), "reply-boundary-")), path = pj(root, "authored_prs");
  const url = "https://github.com/acme/app/pull/1", at = "2026-01-02T00:00:00Z";
  const comment = (id: string, createdAt = at) => ({ id, createdAt, author: { __typename: "User", login: "alice" } });
  const live = { ...base, url, state: "OPEN", headRefOid: "h", number: 1, repository: { nameWithOwner: "acme/app" }, author: { login: "me" } };
  const page = (nodes: any[], startCursor: string, headRefOid = "h") => JSON.stringify({ data: { repository: { pullRequest: {
    ...live, headRefOid, comments: { nodes, pageInfo: { hasPreviousPage: true, startCursor } },
  } } } });
  store.setMap(pj(root, "authored_parked"), { [url]: { head: "h", at, note: "Hold", follow_up_at: null, comment_ids: ["known"] } });
  const first = page([comment("known")], "before");
  const run = (older: string) => {
    const pages = [first, older];
    return check(path, url, true, () => pages.shift()!);
  };
  expect(run(page([comment("old", "2026-01-01T23:59:59Z")], "done"))).toBe(0);
  expect(() => run(page([comment("new")], "done", "moved"))).toThrow("PR changed");
  expect(humanHold(readAuthored(path)[0], readParked(path))).toBe(true);
  expect(run(page([comment("new")], "done"))).toBe(1);
  expect(readAuthored(path)[0].comment_ids).toEqual(["known", "new"]);
});
