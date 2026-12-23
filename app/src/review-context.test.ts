import { describe, expect, it } from "bun:test";
import { context, DIFF_MAX, diffSection, liveSection } from "./review-context.ts";

const thread = (id: string, isResolved: boolean) => ({ id, isResolved, isOutdated: false, path: "a.ts", line: 3, comments: { nodes: [{ author: { login: "bot" }, body: `note ${id}`, createdAt: "2026-01-01T00:00:00Z" }] } });
const pr = (reviewThreads: object) => ({
  repository: {
    pullRequest: {
      author: { login: "alice" }, title: "t", body: "why", state: "OPEN", headRefOid: "b".repeat(40),
      reviewRequests: { nodes: [{ requestedReviewer: { login: "me" } }, { requestedReviewer: { slug: "core" } }, null] },
      latestReviews: { nodes: [] }, commits: { nodes: [{ commit: { messageHeadline: "fix" } }] }, files: { totalCount: 1, nodes: [{ path: "a.ts" }] }, reviewThreads,
    },
  },
});
const now = "2026-01-01T00:00:00Z";

describe("review evidence", () => {
  it("lists only unresolved threads and names people and teams", () => {
    const out = liveSection(pr({ totalCount: 2, nodes: [thread("T1", true), thread("T2", false)] }), now)!;
    expect(out).toContain("## Unresolved threads: 1\n");
    expect(out).toContain("note T2");
    expect(out).not.toContain("note T1");
    expect(out).toContain('"reviewRequests":["me","team:core","unknown"]');
  });
  it("includes PR conversation and review bodies when revisiting an approval", () => {
    const data = pr({ totalCount: 0, nodes: [] });
    Object.assign(data.repository.pullRequest, {
      comments: { totalCount: 1, nodes: [{ body: "new objection", updatedAt: now }] },
      latestReviews: { nodes: [{ state: "CHANGES_REQUESTED", body: "fix this" }] },
    });
    const out = liveSection(data, now)!;
    expect(out).toContain("new objection");
    expect(out).toContain("fix this");
  });
  it("never states a thread count it did not read in full", () => {
    expect(liveSection(pr({ totalCount: 101, nodes: [thread("T1", true)] }), now)).toContain("## Unresolved threads: unknown");
  });
  it("inlines a whole diff or points at the file, never a cut one", () => {
    expect(diffSection("+a\n+b", "/tmp/d")).toContain("(2 lines, complete; also at /tmp/d)\n+a\n+b");
    const long = diffSection("x".repeat(DIFF_MAX + 1), "/tmp/d");
    expect(long).toContain("Read all of /tmp/d");
    expect(long).not.toContain("xxx");
    expect(diffSection("", "/tmp/d")).toContain("unavailable");
  });
  it("tells the run to read what could not be collected, and still gives it the rules", () => {
    expect(liveSection({ repository: null }, now)).toBeNull();
    const out = context(undefined, null, diffSection(null, "/tmp/d"), "RULES");
    for (const s of ["RULES", "read it and its threads with gh", "gh pr diff", "the row is not in the ledger"]) expect(out).toContain(s);
  });
  it("distinguishes silent completion from pending commands and uncertain writes", () => {
    const out = context(undefined, null, "", "");
    expect(out).toContain("execution state and exit code");
    expect(out).toContain("Wait while it is running");
    expect(out).toContain("completed command can have empty output");
    expect(out).toContain("check the destination before retrying");
  });
  it("carries the gate's verdict on the stored state", () => {
    expect(context({ status: "queued" }, null, "", "")).toContain('{"action":"review","reasons":["live PR state has not been synced"]}');
  });
});
