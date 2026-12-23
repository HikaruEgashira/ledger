// Suppress triage only for errors retried by full sync.
import { WITHDRAWAL_STARTED, syncRetriesError, EVIDENCE_ESCAPE_RE, EVIDENCE_MISSING_RE, REPO_UNRESOLVED_RE, UNAVAILABLE_RE, evidencePathConfined } from "./reviewctl/core.ts";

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
    id: "withdrawal-reconciliation",
    handling: "Sync reads the exact review on GitHub before clearing an interrupted withdrawal.",
    match: (r) => r.withdrawal?.write_outcome === "unknown" && r.last_error === WITHDRAWAL_STARTED,
  },
  {
    id: "github-rate-limit",
    handling: "Primary GitHub API rate limit of the shared token; UNAVAILABLE_RE matches it, so sync stops the run without marking rows and retries these rows once the limit resets.",
    match: (r) => /API rate limit (?:already )?exceeded/i.test(err(r)),
  },
  {
    id: "github-network-no-route",
    handling: "The host had no network route to GitHub; this is a transient host or network outage and sync retries the row through UNAVAILABLE_RE.",
    match: (r) => /no route to host/.test(err(r)),
  },
  {
    id: "outage",
    handling: "Host or GitHub unavailable; sync retries these rows on its own (UNAVAILABLE_RE).",
    match: (r) => !REPO_UNRESOLVED_RE.test(err(r)) && UNAVAILABLE_RE.test(err(r)),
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
    id: "repo-unresolved-transient",
    handling: "GitHub answers a token or auth glitch with 'Could not resolve to a Repository' for an existing repo; sync retries these rows itself (REPO_UNRESOLVED_RE) and they return to queued.",
    match: (r) => !r.repo_unresolved_repeated && REPO_UNRESOLVED_RE.test(err(r)),
  },
];

/** Id of the first known error matching `row`, or null. */
export function knownError(row: Row, known: KnownError[] = KNOWN_ERRORS): string | null {
  if (!syncRetriesError(row)) return null;
  return known.find((k) => k.match(row))?.id ?? null;
}
