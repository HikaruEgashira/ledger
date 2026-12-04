import { describe, expect, it } from "bun:test";
import { errorTargets, knownError, signature, TRIAGE_PRIORITY } from "./error-triage.ts";
import { plan } from "./queue.ts";

const row = (n: number, last_error: string, extra: Record<string, any> = {}) => ({ url: `https://github.com/o/r/pull/${n}`, status: "error", last_error, live: { state: "OPEN" }, ...extra });
const known = [{ id: "gave-up", pattern: "delivery monitoring gave up", handling: "terminal" }];

describe("error triage", () => {
  it("groups errors of one cause into a single job across PRs", () => {
    const t = errorTargets([
      row(1, "merge failed for https://github.com/o/r/pull/1 at abc1234def: base 'main' changed"),
      row(2, "merge failed for https://github.com/o/r/pull/2 at 9876fedcba: base 'release' changed"),
      row(3, "schema mismatch: missing field decision"),
    ], known);
    expect(t.length).toBe(2);
    const merge = t.find((x) => x.members.length === 2)!;
    expect(merge.members).toEqual(["https://github.com/o/r/pull/1", "https://github.com/o/r/pull/2"]);
    expect(merge.url.startsWith("triage:")).toBe(true);
  });
  it("never triages known errors, outages, drafts, closed PRs or non-error rows", () => {
    expect(errorTargets([
      row(1, "delivery monitoring gave up after 7d"),
      row(2, "HTTP 502 from api"),
      row(3, "boom", { live: { state: "OPEN", isDraft: true } }),
      row(4, "boom", { live: { state: "MERGED" } }),
      row(5, "boom", { status: "queued" }),
    ], known)).toEqual([]);
    expect(knownError("delivery monitoring gave up", known)).toBe("gave-up");
  });
  it("keeps the key stable as members join, so a done triage is not rerun", () => {
    const a = errorTargets([row(1, "x failed at 1")], known)[0]!;
    const b = errorTargets([row(1, "x failed at 1"), row(2, "x failed at 2")], known)[0]!;
    expect(b.url).toBe(a.url);
    const first = plan({}, [a], 0, () => false);
    first.start[0]!.pid = 1;
    first.start[0]!.exit_code = 0;
    const settled = plan(first.queue, [b], 1, () => false);
    expect(settled.queue[a.url]!.state).toBe("done");
    const later = plan(settled.queue, [b], 2, () => false);
    expect(later.start).toEqual([]);
    expect(later.queue[a.url]!.members).toEqual(b.members);
  });
  it("starts before every other job", () => {
    const review = { url: "https://github.com/o/r/pull/9", scope: "s", head: "h", updated: "u", priority: 1 };
    const [t] = errorTargets([row(1, "boom")], known);
    expect(t!.priority).toBe(TRIAGE_PRIORITY);
    expect(plan({}, [review, t!], 0, () => false, 1).start[0]!.url).toBe(t!.url);
  });
  it("masks PR-specific parts only", () => {
    expect(signature("Run 123 on `x` failed")).toBe(signature("Run 456 on `y` failed"));
    expect(signature("a failed")).not.toBe(signature("b failed"));
  });
});
