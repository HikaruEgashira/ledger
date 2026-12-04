// One shape for "why this PR is in my review queue", whatever tool asked: GitHub, the scope poller, a work-tool task, or any future source.
type Row = Record<string, any>;

/** required: someone asked me, so the run must leave a verdict. optional: I picked it up myself, so silence is fine and another reviewer may own it. */
export type ReviewStrength = "required" | "optional";

export interface ReviewRequest {
  /** Where the request came from: "github", "review-poller", "task", or any other tool's name. */
  source: string;
  /** Who asked (login, task id, scope owner); null when unknown. */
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

const str = (v: unknown) => (typeof v === "string" && v ? v : null);

/** A generic `review_requests` entry written by any tool; malformed entries are dropped. */
function generic(v: unknown): ReviewRequest | null {
  if (!v || typeof v !== "object") return null;
  const r = v as Row;
  const source = str(r.source);
  if (!source || (r.strength !== "required" && r.strength !== "optional")) return null;
  return { source, from: str(r.from), scope: str(r.scope) ?? DIRECT, strength: r.strength, active: r.active !== false, ...(str(r.at) ? { at: r.at } : {}) };
}

/** Every review request a ledger row carries: the generic `review_requests` list plus the fields older intake paths write. */
export function reviewRequests(row: Row): ReviewRequest[] {
  const out: ReviewRequest[] = [];
  const intake = row.intake ?? {};
  if (intake.source === POLLER_SOURCE) {
    if (str(intake.scope)) out.push({ source: POLLER_SOURCE, from: null, scope: intake.scope, strength: "optional", active: true, ...(str(intake.observed_at) ? { at: intake.observed_at } : {}) });
  } else if (String(intake.reason ?? "").includes(LEGACY_REASON))
    out.push({ source: POLLER_SOURCE, from: null, scope: "ai-driven-dev", strength: "optional", active: true });
  const gh = row.review_request;
  if (gh && typeof gh === "object")
    out.push({ source: "github", from: str(gh.reviewer), scope: DIRECT, strength: "required", active: gh.active === true, ...(str(gh.observed_at) ? { at: gh.observed_at } : {}) });
  if (row.ask)
    out.push({ source: "task", from: str(row.ask.task), scope: DIRECT, strength: "required", active: true, ...(str(row.ask.at) ? { at: row.ask.at } : {}) });
  for (const r of Array.isArray(row.review_requests) ? row.review_requests : []) {
    const g = generic(r);
    if (g) out.push(g);
  }
  return out;
}

/** The queue's reading of a row: its scope (first scoped request, else direct) and whether any active request requires a verdict. */
export function reviewIntent(row: Row): { scope: string; requested: boolean } {
  const reqs = reviewRequests(row).filter((r) => r.active);
  return {
    scope: reqs.find((r) => r.scope !== DIRECT)?.scope ?? DIRECT,
    requested: reqs.some((r) => r.strength === "required"),
  };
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
