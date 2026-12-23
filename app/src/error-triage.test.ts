import { describe, expect, it } from "bun:test";
import { errorTargets, signature, TRIAGE_PRIORITY } from "./error-triage.ts";
import { KNOWN_ERRORS } from "./known-errors.ts";
import { BACKOFF_MS, MAX_ATTEMPTS, plan } from "./queue.ts";

const row = (n: number, last_error: string, extra: Record<string, any> = {}) => ({ url: `https://github.com/o/r/pull/${n}`, status: "error", last_error, live: { state: "OPEN" }, ...extra });
const known = KNOWN_ERRORS;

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
      row(1, "no route to host"),
      row(2, "HTTP 502 from api"),
      row(3, "boom", { live: { state: "OPEN", isDraft: true } }),
      row(4, "boom", { live: { state: "MERGED" } }),
      row(5, "boom", { status: "queued" }),
    ], known)).toEqual([]);
  });
  it("retries an unresolved group after backoff, including new members and old done jobs", () => {
    const [a] = errorTargets([row(1, "x failed at 1")]);
    const [b] = errorTargets([row(1, "x failed at 1"), row(2, "x failed at 2")]);
    expect(b.url).toBe(a.url);
    const first = plan({}, [a], 0, () => false);
    Object.assign(first.start[0], { pid: 1, exit_code: 0 });
    const later = plan(first.queue, [b], 1, () => false);
    expect(later.start).toEqual([]);
    expect(later.queue[a.url]).toMatchObject({ state: "waiting", members: b.members });
    expect(plan(later.queue, [b], 1 + BACKOFF_MS, () => false).start).toHaveLength(1);
    const old = { ...first.start[0], state: "done" as const, attempts: MAX_ATTEMPTS };
    expect(plan({[a.url]: old}, [a], 1, () => false).queue[a.url].state).toBe("exhausted");
    expect(plan(first.queue, [], 1, () => false).queue).toEqual({});
  });
  it("keeps unresolved refusals and interrupted writes visible and respects the worker cap", () => {
    const errors = ["delivery monitoring gave up after 7d", "guarded review withdrawal started; write outcome is not yet confirmed",
      "commit-bound request-changes write was rejected (HTTP 422): gh: Unprocessable Entity (HTTP 422)",
      "commit-bound request-changes write was rejected (HTTP 403): gh: Resource not accessible by integration (HTTP 403)",
      "commit-bound approval write was rejected (HTTP 403): gh: Resource not accessible by integration (HTTP 403)"];
    const targets = errorTargets(errors.map((msg, i) => row(i, msg)));
    expect(targets.flatMap(t => t.members)).toHaveLength(errors.length);
    expect(plan({}, targets, 0, () => false, 50, 1).start).toHaveLength(1);
    expect(errorTargets(Array.from({length: 500}, (_, i) => row(i, errors[2])))).toHaveLength(1);
  });
  it("a diagnosis predicate cannot exclude a row without a retry path", () => {
    const diagnosed = [{ id: "diagnosed", handling: "investigated", match: () => true }];
    expect(errorTargets([row(1, "still broken")], diagnosed)).toHaveLength(1);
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
