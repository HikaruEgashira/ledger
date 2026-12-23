// Why a PR is in my review queue, whatever tool asked (GitHub, a scope poller, a work-tool task, ...), and whether a
// peer already owns it. Proved in formal/Formal/Review.lean; formal/conformance/check-core.ts compares the two.
type Row = Record<string, any>;

/** required: someone asked me, so the run must leave a verdict. optional: I picked it up myself, so silence is fine and another reviewer may own it. */
export type ReviewStrength = "required" | "optional";

export interface ReviewRequest {
  /** Where the request came from: "github", "review-poller", "task", or any other tool's name. */
  source: string;
  /** Who asked (login, task id); null when unknown. */
  from: string | null;
  /** Queue scope the request belongs to; "direct" when it is not a poller scope. */
  scope: string;
  strength: ReviewStrength;
  active: boolean;
  at?: string;
}

export const DIRECT = "direct";
export const POLLER_SOURCE = "review-poller";
const LEGACY_REASON = "team poller";

const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const at = (v: unknown) => (str(v) ? { at: v as string } : {});

/** A generic `review_requests` entry written by any tool; malformed entries are dropped. */
function generic(v: unknown): ReviewRequest | null {
  if (!v || typeof v !== "object") return null;
  const r = v as Row;
  const source = str(r.source);
  if (!source || (r.strength !== "required" && r.strength !== "optional")) return null;
  return { source, from: str(r.from), scope: str(r.scope) ?? DIRECT, strength: r.strength, active: r.active !== false, ...at(r.at) };
}

/** Every review request a ledger row carries: the generic `review_requests` list plus the fields older intake paths write. */
export function reviewRequests(row: Row): ReviewRequest[] {
  const out: ReviewRequest[] = [];
  const intake = row.intake ?? {};
  if (intake.source === POLLER_SOURCE) {
    const scope = str(intake.scope);
    if (scope) out.push({ source: POLLER_SOURCE, from: null, scope, strength: "optional", active: true, ...at(intake.observed_at) });
  } else if (String(intake.reason ?? "").includes(LEGACY_REASON))
    out.push({ source: POLLER_SOURCE, from: null, scope: "ai-driven-dev", strength: "optional", active: true });
  const gh = row.review_request;
  if (gh && typeof gh === "object")
    out.push({ source: "github", from: str(gh.reviewer), scope: DIRECT, strength: "required", active: gh.active === true, ...at(gh.observed_at) });
  if (row.ask) out.push({ source: "task", from: str(row.ask.task), scope: DIRECT, strength: "required", active: true, ...at(row.ask.at) });
  for (const r of Array.isArray(row.review_requests) ? row.review_requests : []) {
    const g = generic(r);
    if (g) out.push(g);
  }
  return out;
}

/** Lean `requested`: some active request requires a verdict. */
export const isRequested = (reqs: ReviewRequest[]): boolean => reqs.some((r) => r.active && r.strength === "required");
/** Lean `scopeOf`: the first active scoped request's scope, else direct. */
export const scopeOf = (reqs: ReviewRequest[]): string => reqs.find((r) => r.active && r.scope !== DIRECT)?.scope ?? DIRECT;

/** The queue's reading of a row: its scope and whether any active request requires a verdict. */
export function reviewIntent(row: Row): { scope: string; requested: boolean } {
  const reqs = reviewRequests(row);
  return { scope: scopeOf(reqs), requested: isRequested(reqs) };
}

/** Add or refresh one tool's request on a row (keyed by source + from); returns whether the row changed. */
export function putReviewRequest(row: Row, req: ReviewRequest): boolean {
  const list: Row[] = Array.isArray(row.review_requests) ? row.review_requests : [];
  const i = list.findIndex((r) => r?.source === req.source && (r?.from ?? null) === req.from);
  if (i >= 0 && JSON.stringify(list[i]) === JSON.stringify(req)) return false;
  if (i >= 0) list[i] = req;
  else list.push(req);
  row.review_requests = list;
  return true;
}

/** What other reviewers did on the PR, abstracted to the facts the ownership rule reads (Lean `Peers`). */
export interface Peers {
  /** Another human (not the author, me, or a bot) approved, requested changes, or commented. */
  reviewed: boolean;
  /** One of those reviews is an approval. */
  approved: boolean;
  botAuthor: boolean;
  /** GitHub still says REVIEW_REQUIRED (second approval, CODEOWNERS). */
  reviewRequired: boolean;
}

/** Lean `Formal.lower`: ASCII-only lower case, so code and model agree on every string (GitHub logins and repo names are ASCII). */
export const asciiLower = (s: string): string => s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));

const REVIEW_BOTS = new Set(["coderabbitai", "claude", "copilot-pull-request-reviewer", "github-actions", "devin-ai-integration"]);
export const isBotLogin = (login: string): boolean => {
  const l = asciiLower(login);
  return REVIEW_BOTS.has(l) || l.endsWith("[bot]") || l.startsWith("app/");
};

/** GitHub user identity on a timeline event, comment, or review. */
export interface GitHubActor {
  login?: string | null;
  type?: string | null;
}

export const isBot = (actor?: GitHubActor | null): boolean =>
  actor?.type === "Bot" || isBotLogin(actor?.login ?? "");

/** An absent login is unknown and cannot count as a human intervention. */
export const isHumanActor = (actor?: GitHubActor | null): boolean => Boolean(actor?.login) && !isBot(actor);

/** Lean `Who`: how `peers` classifies a review's login. */
export type Who = "unknown" | "author" | "self" | "bot" | "human";
/** Lean `whoOf`: empty → unknown; exact author → author; case-folded `selves` → self; review bots → bot; else human. */
export function whoOf(login: string, author: string, selves: Set<string>): Who {
  if (!login) return "unknown";
  if (login === author) return "author";
  if (selves.has(asciiLower(login))) return "self";
  return isBotLogin(login) ? "bot" : "human";
}
const COUNTED = new Set(["APPROVED", "CHANGES_REQUESTED", "COMMENTED"]);

export function peers(live: Row, selves: Set<string>): Peers {
  const author = String(live?.author?.login ?? "");
  const others = ((live?.latestReviews ?? []) as Row[]).filter(
    (r) => whoOf(String(r?.author?.login ?? ""), author, selves) === "human" && COUNTED.has(r?.state),
  );
  return {
    reviewed: others.length > 0,
    approved: others.some((r) => r.state === "APPROVED"),
    botAuthor: isBotLogin(author),
    reviewRequired: live?.reviewDecision === "REVIEW_REQUIRED",
  };
}

/** The poller records this judgment for every PR in an owned scope. It does not create a direct request. */
export const OWNED_REASON = "owned review scope";
/** The first active scope is resolved against current settings, including for older judgments. */
export function ownedReview(row: Row, ownedScopes?: ReadonlySet<string>): boolean {
  const scope = scopeOf(reviewRequests(row));
  return scope !== DIRECT && !!ownedScopes?.has(scope);
}

/** Lean `takenByOther`: peer reviews only displace optional work outside owned scopes. */
export const takenByOther = (p: Peers, owned = false): boolean => !owned && p.reviewed && !p.botAuthor && !(p.reviewRequired && p.approved);

/** Lean `admitted`: a queued PR stays in my queue when someone asked me, or no peer owns it. */
export const admitted = (reqs: ReviewRequest[], p: Peers, owned = false): boolean => isRequested(reqs) || !takenByOther(p, owned);

/** Lean `holdSettles`: a clean exit settles a run as done only when it owes no verdict (requested, or a bot PR it must fix). */
export const holdSettles = (owesVerdict: boolean, clean: boolean): boolean => clean && !owesVerdict;
