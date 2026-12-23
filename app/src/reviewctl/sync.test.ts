import { syncFailed } from "./commands.ts";
import { errorTargets } from "../error-triage.ts";
import { describe, expect, it } from "bun:test";
import {
  ReviewCtlError,
} from "../lib/util.ts";
import { WITHDRAWAL_STARTED, GhTimeout, monitorWithOutage, OUTAGE_PROBE_MS, outageProbeDue, prefetchSync, syncRows } from "./core.ts";

const row = (n: number) => ({ url: `https://github.com/example-org/x/pull/${n}`, status: "queued" });
const stall = () => {
  throw new GhTimeout("gh pr view timed out");
};

describe("syncRows on GitHub stalls", () => {
  it("keeps status and defers a timed-out row", () => {
    const rows = [row(1)];
    expect(syncRows(rows, null, stall)).toEqual([
      { event: "SYNC_DEFERRED", url: rows[0].url, error: "gh pr view timed out" },
    ]);
    expect(rows[0]).toMatchObject({ status: "queued", last_error: "gh pr view timed out" });
  });
  it("retries a timeout once", () => {
    let calls = 0;
    const viewer = () => {
      if (!calls++) stall();
      throw new ReviewCtlError("boom");
    };
    const rows = [row(1)];
    expect(syncRows(rows, null, viewer)[0]).toMatchObject({ event: "SYNC_FAILED", error: "boom" });
    expect(calls).toBe(2);
  });
  it("aborts the pass after two consecutive stalls", () => {
    const rows = [row(1), row(2), row(3), row(4)];
    expect(syncRows(rows, null, stall).map((e) => e.event)).toEqual([
      "SYNC_DEFERRED",
      "SYNC_DEFERRED",
      "SYNC_ABORTED",
    ]);
    expect(rows.every((r) => r.status === "queued")).toBe(true);
  });
  it("stops the pass once on a credential outage without marking rows error", () => {
    const rows = [row(1), row(2)];
    const viewer = () => {
      throw new ReviewCtlError("ghtkn failed: the ghtkn agent is locked");
    };
    expect(syncRows(rows, null, viewer).map((e) => e.event)).toEqual(["SYNC_UNAVAILABLE"]);
    expect(rows.every((r) => r.status === "queued")).toBe(true);
  });
  it("treats SAML-revoked or bad-credential tokens as a workspace outage", () => {
    for (const msg of [
      "GraphQL: Resource protected by organization SAML enforcement. Your token's access was revoked.",
      "HTTP 401: Bad credentials (https://api.github.com/graphql)",
      "To get started with GitHub CLI, please run:  gh auth login\nAlternatively, populate the GH_TOKEN environment variable with a GitHub API authentication token.",
    ]) {
      const rows = [row(1), row(2)];
      const viewer = () => {
        throw new ReviewCtlError(msg);
      };
      expect(syncRows(rows, null, viewer).map((e) => e.event)).toEqual(["SYNC_UNAVAILABLE"]);
      expect(rows.every((r) => r.status === "queued")).toBe(true);
    }
  });
  it("treats GitHub rate limits and server-side failures as a workspace outage", () => {
    for (const msg of [
      "HTTP 403: You have exceeded a secondary rate limit. Please wait a few minutes before you try again.",
      "HTTP 504: 504 Gateway Timeout (https://api.github.com/graphql)",
      "HTTP 502: 502 Bad Gateway (https://api.github.com/graphql)",
      "HTTP 500 (https://api.github.com/graphql)",
      "post-approval verification failed: gh pr view timed out",
      'Post "https://api.github.com/graphql": dial tcp 1.2.3.4:443: i/o timeout',
      'read: no route to host',
      "GraphQL: Something went wrong while executing your query on 2026-11-19T00:00:00Z.",
      `Post "https://api.github.com/graphql": read tcp 10.0.0.1:5000->1.2.3.4:443: read: can't assign requested address`,
    ]) {
      const rows = [row(1), row(2)];
      const viewer = () => {
        throw new ReviewCtlError(msg);
      };
      expect(syncRows(rows, null, viewer).map((e) => e.event)).toEqual(["SYNC_UNAVAILABLE"]);
      expect(rows.every((r) => r.status === "queued")).toBe(true);
    }
  });
  it("auto-resumes rows errored by a secondary rate limit", () => {
    const rows = [{ ...row(1), status: "error", last_error: "HTTP 403: You have exceeded a secondary rate limit." }];
    let calls = 0;
    syncRows(rows as never, null, () => {
      calls++;
      throw new ReviewCtlError("boom");
    });
    expect(calls).toBe(1);
  });
  it("auto-resumes rows errored by a logged-out gh CLI", () => {
    const rows = [{ ...row(1), status: "error", last_error: "To get started with GitHub CLI, please run:  gh auth login" }];
    let calls = 0;
    syncRows(rows as never, null, () => {
      calls++;
      throw new ReviewCtlError("boom");
    });
    expect(calls).toBe(1);
  });
  it("auto-resumes rows errored by a GitHub network route outage", () => {
    const rows = [{ ...row(1), status: "error", last_error: 'read: no route to host' }];
    let calls = 0;
    syncRows(rows as never, null, () => {
      calls++;
      throw new ReviewCtlError("boom");
    });
    expect(calls).toBe(1);
  });
  it("halts on the first row failure and skips error rows on later ticks", () => {
    const rows = [row(1), row(2)];
    let calls = 0;
    const viewer = () => {
      calls++;
      throw new ReviewCtlError("boom");
    };
    expect(syncRows(rows, null, viewer).map((e) => e.event)).toEqual(["SYNC_FAILED", "SYNC_HALTED"]);
    expect(rows.map((r) => r.status)).toEqual(["error", "queued"]);
    syncRows(rows, null, viewer);
    expect(calls).toBe(2);
  });
});

describe("syncRows on outage-errored rows", () => {
  const live = () => {
    throw new ReviewCtlError("boom");
  };
  it("auto-resumes rows errored by a credential outage", () => {
    const rows = [{ url: "https://github.com/example-org/x/pull/1", status: "error", last_error: "GraphQL: Resource protected by organization SAML enforcement." }];
    expect(syncRows(rows, null, live).map((e) => e.event)).toContain("SYNC_FAILED");
  });
  it("leaves PR-specific error rows for explicit --url", () => {
    const rows = [{ url: "https://github.com/example-org/x/pull/1", status: "error", last_error: "boom" }];
    expect(syncRows(rows, null, live)).toEqual([]);
  });
});

describe("monitorWithOutage", () => {
  const down = { event: "SYNC_UNAVAILABLE", error: "HTTP 401: Bad credentials", skipped: 3 };
  it("reports a new outage once and records it", () => {
    const r = monitorWithOutage(null, 0, () => [down]);
    expect(r.events).toEqual([down]);
    expect(r.outage).toEqual({ error: down.error, last_probe_ms: 0 });
  });
  it("skips GitHub until the probe interval elapses", () => {
    let calls = 0;
    const r = monitorWithOutage({ error: down.error, last_probe_ms: 0 }, OUTAGE_PROBE_MS - 1, () => (calls++, []));
    expect(calls).toBe(0);
    expect(r.events).toEqual([]);
  });
  it("silences the same outage when only timestamps differ", () => {
    const a = { ...down, error: "Nov 20 09:01:02 ERR ghtkn failed version=1.2.3" };
    const b = { ...down, error: "Nov 21 10:11:12 ERR ghtkn failed version=1.2.3" };
    const r = monitorWithOutage({ error: a.error, last_probe_ms: 0 }, OUTAGE_PROBE_MS, () => [b]);
    expect(r.events).toEqual([]);
  });
  it("silences a repeated identical outage", () => {
    const r = monitorWithOutage({ error: down.error, last_probe_ms: 0 }, OUTAGE_PROBE_MS, () => [down]);
    expect(r.events).toEqual([]);
    expect(r.outage?.last_probe_ms).toBe(OUTAGE_PROBE_MS);
  });
  it("clears the outage after a successful probe", () => {
    const ok = { event: "PR_UPDATED", url: "u" };
    const r = monitorWithOutage({ error: down.error, last_probe_ms: 0 }, OUTAGE_PROBE_MS, () => [ok]);
    expect(r).toEqual({ events: [ok], outage: null });
  });
});

describe("prefetchSync", () => {
  const boom = () => {
    calls++;
    throw new ReviewCtlError("boom");
  };
  let calls = 0;
  it("fetches before apply and replays the results without calling GitHub again", () => {
    calls = 0;
    const apply = prefetchSync([row(1)], boom);
    expect(calls).toBe(1);
    const fresh = [row(1)];
    expect(apply(fresh)[0]).toMatchObject({ event: "SYNC_FAILED", error: "boom" });
    expect(fresh[0]).toMatchObject({ status: "error", last_error: "boom" });
    expect(calls).toBe(1);
  });
  it("replays a timeout retry in order", () => {
    let n = 0;
    const apply = prefetchSync([row(1)], () => {
      if (!n++) stall();
      throw new ReviewCtlError("boom");
    });
    expect(apply([row(1)])[0]).toMatchObject({ event: "SYNC_FAILED", error: "boom" });
  });
  it("leaves rows changed or added during the fetch for the next pass", () => {
    calls = 0;
    const apply = prefetchSync([row(1)], boom);
    const fresh = [{ ...row(1), decision: { action: "wait_ci" } }, row(2)];
    expect(apply(fresh)).toEqual([]);
    expect(fresh.map((r) => r.status)).toEqual(["queued", "queued"]);
  });
  it("does not mutate the unlocked snapshot", () => {
    const snapshot = [row(1)];
    prefetchSync(snapshot, boom);
    expect(snapshot[0]).toEqual(row(1));
  });
});

describe("outageProbeDue", () => {
  it("probes without an outage or once the throttle elapses", () => {
    expect(outageProbeDue(null, 0)).toBe(true);
    expect(outageProbeDue({ error: "x", last_probe_ms: 0 }, OUTAGE_PROBE_MS - 1)).toBe(false);
    expect(outageProbeDue({ error: "x", last_probe_ms: 0 }, OUTAGE_PROBE_MS)).toBe(true);
  });
});

describe("syncRows on error rows", () => {
  const viewed: string[] = [];
  const viewer = (u: string) => {
    viewed.push(u);
    throw new GhTimeout("stop");
  };
  it("resumes a row whose frozen evidence file is gone, but not other PR-specific errors", () => {
    const gone = { ...row(1), status: "error", last_error: "cannot read evidence artifact a.json: ENOENT: no such file" };
    const other = { ...row(2), status: "error", last_error: "evidence artifact changed after it was recorded" };
    syncRows([gone, other], null, viewer);
    expect([...new Set(viewed)]).toEqual([gone.url]);
  });
  it("resumes a confined evidence_path that escaped under a foreign ROOT, but not a `..` path", () => {
    viewed.length = 0;
    const esc = { status: "error", last_error: "evidence_path escapes the workspace" };
    const foreign = { ...row(3), ...esc, evidence_path: "review-artifacts/records/a.json" };
    const tampered = { ...row(4), ...esc, evidence_path: "../a.json" };
    syncRows([foreign, tampered], null, viewer);
    expect([...new Set(viewed)]).toEqual([foreign.url]);
  });
});

describe("interrupted withdrawal", () => {
  const base = "a".repeat(40), head = "b".repeat(40), url = row(1).url;
  const ref = { review_id: 7, review_url: url + "#pullrequestreview-7", head_sha: head, base_sha: base };
  const live = { url, state: "OPEN", baseRefOid: base, headRefOid: head, checks: [], isDraft: false };
  const receipt = { id: 7, html_url: ref.review_url, state: "DISMISSED", commit_id: head, node_id: "review" };
  const interrupted = () => ({
    url, status: "error", last_error: WITHDRAWAL_STARTED,
    change_request: { ...ref, verification: "confirmed", write_outcome: "confirmed" },
    withdrawal: { ...ref, write_outcome: "unknown" },
  });
  it("uses a single read and settles only the exact review, even if the PR moved", () => {
    const r = interrupted();
    let calls = 0;
    expect(errorTargets([r])).toEqual([]);
    const apply = prefetchSync([r], () => ({ ...live, headRefOid: "c".repeat(40) }), (u, id) => {
      calls++;
      expect([u, id]).toEqual([url, 7]);
      return receipt;
    });
    expect(calls).toBe(1);
    apply([r]);
    expect(calls).toBe(1);
    expect(r).toMatchObject({ status: "queued", last_error: null, change_request: { verification: "withdrawn" },
      withdrawal: { write_outcome: "confirmed", verification: "confirmed" } });
  });
  it("keeps a concurrent update made while reading", () => {
    const r = interrupted();
    const apply = prefetchSync([r], () => live, () => receipt);
    r.last_error = "new failure";
    apply([r]);
    expect(r.withdrawal.write_outcome).toBe("unknown");
    expect(r.last_error).toBe("new failure");
  });
  it("a still-standing exact review settles a missed write, including after a read failure", () => {
    const r = interrupted();
    const failure = syncRows([r], null, () => live, { readReview: () => { throw new ReviewCtlError("unreadable"); } });
    expect(syncFailed(failure)).toBe(true);
    expect(r.withdrawal.write_outcome).toBe("unknown");
    expect(errorTargets([r])).toHaveLength(1);
    const readReview = () => ({ ...receipt, state: "CHANGES_REQUESTED", node_id: undefined });
    expect(syncFailed(syncRows([r], null, () => live, { readReview }))).toBe(false);
    expect(r).toMatchObject({ status: "queued", last_error: null, withdrawal: { write_outcome: "rejected" },
      change_request: { verification: "confirmed" } });
  });
  it.each(["MERGED", "CLOSED"])("applies %s before trying to reconcile a write", (state) => {
    const r = interrupted();
    syncRows([r], null, () => ({ ...live, isDraft: true, state }), { readReview: () => { throw Error("unexpected read"); } });
    expect(r.status).toBe(state === "CLOSED" ? "closed" : "merged_waiting_release");
    expect(r.withdrawal.write_outcome).toBe("unknown");
  });
  it.each(["x", "ghtkn"])("missing repository %s does not starve later rows and recurs in triage", (repo) => {
    const rows = [row(1), row(2)];
    let reads = 0;
    const viewer = (u: string) => {
      if (u === url) throw new ReviewCtlError(`GraphQL: Could not resolve to a Repository with the name 'example-org/${repo}'. (repository)`);
      reads++;
      return { ...live, url: u };
    };
    for (let i = 1; i <= 3; i++) {
      const events = prefetchSync(rows, viewer)(rows);
      expect(events.some(e => e.event === "SYNC_HALTED")).toBe(false);
      expect(reads).toBe(i);
      expect(errorTargets(rows)).toHaveLength(i === 1 ? 0 : 1);
      if (i === 3) expect(syncFailed(syncRows(rows, url, viewer))).toBe(true);
    }
    syncRows(rows, null, u => ({ ...live, url: u }));
    expect(rows[0].status).toBe("queued");
    expect(errorTargets(rows)).toEqual([]);
  });
  it.each([{ id: 8 }, { commit_id: base }, { html_url: "elsewhere" }, { state: "APPROVED" },
    { id: 8, state: "CHANGES_REQUESTED" }, { commit_id: base, state: "CHANGES_REQUESTED" }, { html_url: "elsewhere", state: "CHANGES_REQUESTED" }])(
    "keeps an inconclusive write blocked and visible for triage (%j)", (patch) => {
      const r = interrupted();
      const readReview = () => ({ ...receipt, ...patch });
      expect(syncRows([r], null, () => live, { readReview })[0].event).toBe("SYNC_FAILED");
      expect(r.withdrawal.write_outcome).toBe("unknown");
      expect(errorTargets([r])).toHaveLength(1);
      expect(syncRows([r], url, () => live, { readReview })[0].event).toBe("SYNC_FAILED");
    });
  it("retries a read outage without clearing the unknown receipt", () => {
    const r = interrupted();
    const apply = prefetchSync([r], () => live, () => { throw new ReviewCtlError("HTTP 502"); });
    const events = apply([r]);
    expect(events[0].event).toBe("SYNC_UNAVAILABLE");
    expect(syncFailed(events)).toBe(true);
    expect(syncFailed(syncRows([r], url, stall))).toBe(true);
    r.last_error = WITHDRAWAL_STARTED;
    expect(r).toEqual(interrupted());
  });
});
