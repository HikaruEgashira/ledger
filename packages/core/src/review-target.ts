// Whether a ledger row is review work now: scope config, drafts, peer ownership, and an already-approved head.
// Proved in formal/Formal/Review.lean (§ targets); formal/conformance/check-core.mjs compares the two.
import { admitted, DIRECT, peers, reviewRequests, scopeOf } from "./review-request.js";

type Row = Record<string, any>;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Lean `glob`: `owner/repo` patterns where `*` matches within one path segment, case-insensitive. */
export function repoExcluder(patterns: string[] = []): (url: string) => boolean {
  const res = patterns.map((p) => new RegExp(`^https://github\\.com/${p.split("*").map(escapeRe).join("[^/]*")}/pull/`, "i"));
  return (url) => res.some((re) => re.test(url));
}

export interface ScopeConfig { name: string; repo?: string; repos?: string[]; exclude_repo_patterns?: string[]; max_age_days?: number }

/** Facts `scopeExcluded` decides on (Lean `ScopeFacts`). */
export interface ScopeFacts {
  /** The row's scope is configured. */
  known: boolean;
  direct: boolean;
  /** Any scope is configured at all. */
  anyScopes: boolean;
  repoExcluded: boolean;
  /** The scope lists repo/repos. */
  restricted: boolean;
  /** The PR's repository is in that list. */
  allowed: boolean;
  tooOld: boolean;
}

/** Lean `scopeExcluded`: a removed scope stops its rows; a direct row has no scope entry and is never stopped by one. */
export const scopeExcluded = (f: ScopeFacts): boolean =>
  !f.known ? !f.direct && f.anyScopes : f.repoExcluded || (f.restricted && !f.allowed) || f.tooOld;

/** Re-applies scope filters every tick, so narrowing a scope also drops PRs already listed under it. */
export function scopeExcluder(scopes: ScopeConfig[], now: number): (url: string, scope: string, updatedAt?: string) => boolean {
  const by = new Map(scopes.map((s) => {
    const allowed = [s.repo, ...(s.repos ?? [])].filter(Boolean).map((r) => r!.toLowerCase());
    return [s.name, { repo: repoExcluder(s.exclude_repo_patterns), maxAge: s.max_age_days, allowed }];
  }));
  return (url, scope, updatedAt) => {
    const s = by.get(scope);
    const repo = url.replace(/^https:\/\/github\.com\//, "").replace(/\/pull\/\d+$/, "").toLowerCase();
    return scopeExcluded({
      known: !!s,
      direct: scope === DIRECT,
      anyScopes: by.size > 0,
      repoExcluded: !!s?.repo(url),
      restricted: !!s?.allowed.length,
      allowed: !!s?.allowed.includes(repo),
      tooOld: !!(s?.maxAge && updatedAt && Date.parse(updatedAt) < now - s.maxAge * 86_400_000),
    });
  };
}

/** approval.verification values (Lean `Verification`); a rejected or unknown write never landed on GitHub. */
export type Verification = "none" | "pending" | "rejected" | "unknown" | "landed";
export const verificationOf = (v: unknown): Verification =>
  v === undefined || v === null ? "none" : v === "pending" ? "pending" : v === "write-rejected" ? "rejected" : v === "write-outcome-unknown" ? "unknown" : "landed";

/** Facts `targetKind` decides on (Lean `TargetFacts`). */
export interface TargetFacts {
  status: "queued" | "approval_pending_verification" | "other";
  excluded: boolean;
  draft: boolean;
  /** Lean `admitted`: requested, or no peer owns it. */
  admitted: boolean;
  /** An approval exists for the current head. */
  approvedSame: boolean;
  evidence: boolean;
  verification: Verification;
}

/** Lean `targetKind`: review a queued PR unless its current head is already approved with evidence; verify a pending approval. */
export function targetKind(f: TargetFacts): "review" | "verify" | null {
  if (f.excluded || f.draft) return null;
  const verifying = f.verification === "pending";
  const landed = f.verification !== "rejected" && f.verification !== "unknown";
  if (f.status === "queued") {
    if (!f.admitted) return null;
    return f.approvedSame && landed && f.evidence && !verifying ? null : "review";
  }
  return f.status === "approval_pending_verification" && verifying ? "verify" : null;
}

/** The facts of one ledger row. */
export function targetFacts(r: Row, excluded: (url: string, scope: string, updatedAt?: string) => boolean, selves: Set<string>): TargetFacts {
  const reqs = reviewRequests(r);
  const head = r.live?.headRefOid ?? r.intake?.head_sha ?? "";
  const approvedHead = r.approval?.head_sha;
  return {
    status: r.status === "queued" || r.status === "approval_pending_verification" ? r.status : "other",
    excluded: excluded(r.url, scopeOf(reqs), r.live?.updatedAt),
    draft: !!r.live?.isDraft,
    admitted: admitted(reqs, peers(r.live ?? {}, selves)),
    approvedSame: !!approvedHead && approvedHead === head,
    evidence: !!(r.evidence_sha256 ?? null),
    verification: verificationOf(r.approval?.verification),
  };
}
