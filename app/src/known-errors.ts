// Ledger errors whose cause is known: each is a pure predicate over the row, so the same row always gets the same verdict.
// A triage that finds a new cause adds an entry here with a test in known-errors.test.ts.
import { EVIDENCE_ESCAPE_RE, EVIDENCE_MISSING_RE, REPO_UNRESOLVED_RE, UNAVAILABLE_RE, evidencePathConfined } from "./reviewctl/core.ts";

type Row = Record<string, any>;
export interface KnownError {
  id: string;
  /** Why no agent needs to look at it. */
  handling: string;
  match: (row: Row) => boolean;
}

const err = (r: Row) => String(r.last_error ?? "");

export const KNOWN_ERRORS: KnownError[] = [
  {
    id: "github-rate-limit",
    handling: "Primary GitHub API rate limit of the shared token; UNAVAILABLE_RE matches it, so sync stops the run without marking rows and retries these rows once the limit resets.",
    match: (r) => /API rate limit (?:already )?exceeded/i.test(err(r)),
  },
  {
    id: "github-network-no-route",
    handling: "The host had no network route to GitHub; this is a transient host or network outage and sync retries the row through UNAVAILABLE_RE.",
    match: (r) => /^(?:Post \"https:\/\/api\.github\.com\/graphql\": )?read tcp \S+->\S+: read: no route to host$/.test(err(r)),
  },
  {
    id: "outage",
    handling: "Host or GitHub unavailable; sync retries these rows on its own (UNAVAILABLE_RE).",
    match: (r) => UNAVAILABLE_RE.test(err(r)),
  },
  {
    id: "delivery-monitoring-gave-up",
    handling: "Terminal by design: delivery tracking stopped after its budget.",
    match: (r) => /delivery monitoring gave up/i.test(err(r)),
  },
  {
    id: "evidence-artifact-missing",
    handling: "Frozen evidence file was deleted; loadArtifact treats ENOENT as no evidence and sync targets the row (EVIDENCE_MISSING_RE) and requeues it for review.",
    match: (r) => EVIDENCE_MISSING_RE.test(err(r)),
  },
  {
    id: "evidence-path-foreign-root",
    handling: "A confined evidence_path only escapes when reviewctl ran under a foreign ROOT (temp checkout); sync retries it from the real ROOT (evidenceErrorRetryable). An absolute or `..` path stays for triage.",
    match: (r) => EVIDENCE_ESCAPE_RE.test(err(r)) && evidencePathConfined(r.evidence_path),
  },
  {
    id: "request-changes-write-rejected-422",
    handling: "Duplicate commit-bound request-changes write; the earlier identical review already stands on GitHub, and request-changes now settles on it instead of erroring.",
    match: (r) => /^commit-bound request-changes write was rejected \(HTTP 422\)/.test(err(r)),
  },
  {
    id: "request-changes-integration-access-403",
    handling: "GitHub rejected the request-changes write because the active integration token cannot access this repository or write reviews; after restoring the integration's repository access and permissions, sync the row to retry it.",
    match: (r) => /^commit-bound request-changes write was rejected \(HTTP 403\): gh: Resource not accessible by integration \(HTTP 403\)$/.test(err(r)),
  },
  {
    id: "withdrawal-started-marker",
    handling: "This is the guarded withdrawal's persisted in-flight marker, written before the GitHub dismissal; the withdrawal command settles it to a verified result or replaces it with a specific unknown or rejected outcome, so the marker itself does not need a separate triage.",
    match: (r) => err(r) === "guarded review withdrawal started; write outcome is not yet confirmed",
  },
  {
    id: "repo-unresolved-transient",
    handling: "GitHub answers a token or auth glitch with 'Could not resolve to a Repository' for an existing repo; sync retries these rows itself (REPO_UNRESOLVED_RE) and they return to queued.",
    match: (r) => REPO_UNRESOLVED_RE.test(err(r)),
  },
];

/** Id of the first known error matching `row`, or null. */
export function knownError(row: Row, known: KnownError[] = KNOWN_ERRORS): string | null {
  return known.find((k) => k.match(row))?.id ?? null;
}
