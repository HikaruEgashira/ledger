import { describe, expect, it } from "bun:test";
import { KNOWN_ERRORS, knownError } from "./known-errors.ts";

const row = (last_error: string) => ({ status: "error", last_error });

describe("known errors", () => {
  it.each([
    ["GraphQL: API rate limit already exceeded for user ID 39324739.", "github-rate-limit"],
    ["HTTP 502 from api", "outage"],
    ["gh pr view timed out", "outage"],
    ['Post "https://api.github.com/graphql": dial tcp 20.27.177.116:443: connect: connection refused', "outage"],
    ['Post "https://api.github.com/graphql": read tcp 10.0.0.1:56333->1.2.3.4:443: read: no route to host', "github-network-no-route"],
    ["delivery monitoring gave up after 7d", "delivery-monitoring-gave-up"],
    [
      "cannot read evidence artifact review-artifacts/records/acme--security-assessment-workspace--513.46b4bd3574475c03.json: ENOENT: no such file or directory, open '/x/review-artifacts/records/a.json'",
      "evidence-artifact-missing",
    ],
    [
      "commit-bound request-changes write was rejected (HTTP 422): gh: Unprocessable Entity (HTTP 422)",
      "request-changes-write-rejected-422",
    ],
    [
      "commit-bound request-changes write was rejected (HTTP 403): gh: Resource not accessible by integration (HTTP 403)",
      "request-changes-integration-access-403",
    ],
    [
      "guarded review withdrawal started; write outcome is not yet confirmed",
      "withdrawal-started-marker",
    ],
    ["GraphQL: Could not resolve to a Repository with the name 'acme/coderabbit'. (repository)", "repo-unresolved-transient"],
  ])("%s -> %s", (msg, id) => expect(knownError(row(msg))).toBe(id));
  it("evidence escape with a confined path is a foreign-root run", () => {
    const r = { status: "error", last_error: "evidence_path escapes the workspace" };
    expect(knownError({ ...r, evidence_path: "review-artifacts/records/example-org--repo--50.ebe3f3151629e17d.json" })).toBe("evidence-path-foreign-root");
    expect(knownError({ ...r, evidence_path: "../outside.json" })).toBeNull();
    expect(knownError({ ...r, evidence_path: "/etc/passwd" })).toBeNull();
  });
  it("leaves unknown errors to triage", () => expect(knownError(row("schema mismatch"))).toBeNull());
  it("has unique ids", () => expect(new Set(KNOWN_ERRORS.map((k) => k.id)).size).toBe(KNOWN_ERRORS.length));
});
