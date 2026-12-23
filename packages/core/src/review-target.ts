// Whether a ledger row is review work now: scope config, drafts, peer ownership, and an already-approved head.
// Proved in formal/Formal/Review.lean (§ targets); formal/conformance/check-core.ts compares the two.
import { admitted, asciiLower, DIRECT, isRequested, ownedReview, peers, reviewRequests, scopeOf } from "./review-request.js";

type Row = Record<string, any>;

/** Lean `globC`: `*` matches within one path segment; other characters match ASCII case-insensitively. */
export function glob(p: string, s: string): boolean {
  const go = (i: number, j: number): boolean => {
    if (i === p.length) return j === s.length;
    if (p[i] === "*") return go(i + 1, j) || (j < s.length && s[j] !== "/" && go(i, j + 1));
    return j < s.length && asciiLower(p[i]!) === asciiLower(s[j]!) && go(i + 1, j + 1);
  };
  return go(0, 0);
}

/** The `owner/repo` part of a PR URL, or null for anything else. */
export const repoOf = (url: string): string | null => /^https:\/\/github\.com\/(.*?)\/pull\//.exec(url)?.[1] ?? null;

/** `exclude_repo_patterns`: a PR is excluded when its repo matches any pattern (Lean `glob`). */
export function repoExcluder(patterns: string[] = []): (url: string) => boolean {
  return (url) => {
    const repo = repoOf(url);
    return repo !== null && patterns.some((p) => glob(p, repo));
  };
}

export interface ScopeConfig { name: string; owned?: boolean; repo?: string; repos?: string[]; exclude_repo_patterns?: string[]; max_age_days?: number }

export interface ScopeExcluder {
  (url: string, scope: string, updatedAt?: string): boolean;
  ownedScopes?: ReadonlySet<string>;
}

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
export function scopeExcluder(scopes: ScopeConfig[], now: number): ScopeExcluder {
  const by = new Map(scopes.map((s) => {
    const allowed = [s.repo, ...(s.repos ?? [])].filter(Boolean).map((r) => asciiLower(r!));
    return [s.name, { repo: repoExcluder(s.exclude_repo_patterns), maxAge: s.max_age_days, allowed }];
  }));
  const excluded: ScopeExcluder = (url, scope, updatedAt) => {
    const s = by.get(scope);
    const repo = url.replace(/^https:\/\/github\.com\//, "").replace(/\/pull\/\d+$/, "");
    const repoKey = asciiLower(repo);
    return scopeExcluded({
      known: !!s,
      direct: scope === DIRECT,
      anyScopes: by.size > 0,
      repoExcluded: !!s?.repo(url),
      restricted: !!s?.allowed.length,
      allowed: !!s?.allowed.includes(repoKey),
      tooOld: !!(s?.maxAge && updatedAt && Date.parse(updatedAt) < now - s.maxAge * 86_400_000),
    });
  };
  excluded.ownedScopes = new Set(scopes.filter(s => s.owned).map(s => s.name));
  return excluded;
}

/** approval.verification values (Lean `Verification`); a rejected or unknown write never landed on GitHub. */
export type Verification = "none" | "pending" | "rejected" | "unknown" | "landed";
export const verificationOf = (v: unknown): Verification =>
  v === undefined || v === null ? "none" : v === "pending" ? "pending" : v === "write-rejected" ? "rejected" : v === "write-outcome-unknown" ? "unknown" : "landed";

/** Facts `targetKind` decides on (Lean `TargetFacts`). */
export interface TargetFacts {
  status: "candidate" | "queued" | "approval_pending_verification" | "other";
  excluded: boolean;
  draft: boolean;
  /** Lean `admitted`: requested, owned, or no peer owns it. */
  admitted: boolean;
  /** An approval exists for the current head. */
  approvedSame: boolean;
  evidence: boolean;
  verification: Verification;
  /** An agent judged this PR mine to review (`relevance.verdict === "relevant"`). */
  relevant: boolean;
}

/** An agent's judgment, from the context, that this PR is mine to review: the only way out of `candidate`. */
export const isRelevant = (r: Row): boolean => r.relevance?.verdict === "relevant";

/** Lean `targetKind`: an unjudged row goes to an agent to judge (triage); review a judged queued PR unless its current head is already approved with evidence; verify a pending approval. */
export function targetKind(f: TargetFacts): "triage" | "review" | "verify" | null {
  if (f.excluded || f.draft) return null;
  if (f.status === "candidate") return "triage";
  const verifying = f.verification === "pending";
  const landed = f.verification !== "rejected" && f.verification !== "unknown";
  if (f.status === "queued") {
    if (!f.relevant) return "triage";
    if (!f.admitted) return null;
    return f.approvedSame && landed && f.evidence && !verifying ? null : "review";
  }
  return f.status === "approval_pending_verification" && verifying ? "verify" : null;
}

/** Scope config never drops a PR someone asked me to review (Lean SC5). */
export const requestedExcluded = (requested: boolean, scopeExcluded: boolean): boolean => !requested && scopeExcluded;

/** The facts of one ledger row. */
export function targetFacts(r: Row, excluded: ScopeExcluder, selves: Set<string>): TargetFacts {
  const reqs = reviewRequests(r);
  const head = r.live?.headRefOid ?? r.intake?.head_sha ?? "";
  const approvedHead = r.approval?.head_sha;
  return {
    status: r.status === "candidate" || r.status === "queued" || r.status === "approval_pending_verification" ? r.status : "other",
    excluded: requestedExcluded(isRequested(reqs), excluded(r.url, scopeOf(reqs), r.live?.updatedAt)),
    draft: !!r.live?.isDraft,
    admitted: admitted(reqs, peers(r.live ?? {}, selves), ownedReview(r, excluded.ownedScopes)),
    approvedSame: !!approvedHead && approvedHead === head,
    evidence: !!(r.evidence_sha256 ?? null),
    verification: verificationOf(r.approval?.verification),
    relevant: isRelevant(r),
  };
}
