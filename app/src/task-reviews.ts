// Work-tool tasks ↔ review ledger: a request naming PRs puts them in the review ledger, and their verdict hands the task back.
import { type Obj, ReviewCtlError, timestamp, withLedgerLock } from "./lib/util.ts";
import { applyLive, applyRequestedLive, currentGeneration, DEFAULT_LEDGER, ghView, hasConfirmedApproval, newRow, POST_MERGE_STATUSES, readLedger, selfApprovedHead, writeLedger } from "./reviewctl/core.ts";

export const TASK_SOURCE = "task";
const PR_RE = /^https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)/;

/** Canonical PR URLs (deduped); anything else is dropped. */
export function prUrls(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const out = new Set<string>();
  for (const v of values) {
    const m = PR_RE.exec(String(v));
    if (m) out.add(`https://github.com/${m[1]}/pull/${m[2]}`);
  }
  return [...out];
}

/** Evaluation may recommend changes before the write. Report only a verified receipt for the current refs. */
export function settledReview(row: Obj): string | null {
  const { status, live, change_request: cr } = row;
  if (status === "closed") return "closed";
  if (status === "merged" || status === "delivery_abandoned" || POST_MERGE_STATUSES.has(status)) return "merged";
  if (live?.isDraft || live?.state !== "OPEN" || !live.headRefOid || !live.baseRefOid) return null;
  const d = row.decision;
  if (status === "ready_to_approve" && d?.action === "approve" && currentGeneration(row, d) &&
      d.head_sha === live.headRefOid && d.base_sha === live.baseRefOid && d.evidence_sha256 &&
      d.evidence_sha256 === row.evidence_sha256 && selfApprovedHead(row)) return "approved";
  if (status === "approved" && row.evidence_sha256 && hasConfirmedApproval(row, live)) return status;
  if (status === "changes_requested" && cr?.write_outcome === "confirmed" && currentGeneration(row, cr) && cr.verification === "confirmed" &&
      cr.base_sha === live.baseRefOid && cr.head_sha === live.headRefOid && row.withdrawal?.write_outcome !== "unknown")
    return status;
  return null;
}

/** Verdicts a re-request reopens; merged and closed rows stay as they are. */
const REREVIEW = new Set(["changes_requested", "escalation", "approved"]);

/** A new request after my verdict puts the ball back with me (Lean RQ20). */
export const reopenOnRequest = (status: string): string => (REREVIEW.has(status) ? "queued" : status);

/** Put the PRs a task asks me to review into the review ledger as requested reviews. */
/** Team slugs whose review request on a PR means another team owns it (config `task_review_owner_teams`). */
export function ownerTeam(live: Obj, teams: Set<string>): string | null {
  for (const q of (live.reviewRequests ?? []) as Obj[]) {
    const slug = String(q?.slug ?? q?.name ?? "").toLowerCase();
    if (slug && teams.has(slug)) return slug;
  }
  return null;
}

export function askReviews(urls: string[], task: string, ledger = DEFAULT_LEDGER, view: (url: string) => Obj = ghView, teams: Set<string> = new Set(), requestId?: string): { added: string[]; asked: string[]; failed: string[]; skipped: string[] } {
  const listed = withLedgerLock(ledger, () => new Map(readLedger(ledger).map((r) => [r.url as string, r])));
  const live = new Map<string, Obj>();
  const failed: string[] = [], skipped: string[] = [];
  for (const url of new Set(urls)) {
    const prior = listed.get(url);
    if (prior && (POST_MERGE_STATUSES.has(prior.status) || prior.status === "delivery_abandoned")) continue;
    try {
      const l = view(url);
      if (l.state === "OPEN" && l.isDraft) failed.push(`${url}: draft`);
      else if (!prior && l.state === "OPEN" && ownerTeam(l, teams)) skipped.push(url);
      else if (["OPEN", "CLOSED", "MERGED"].includes(l.state)) live.set(url, l);
      else failed.push(`${url}: ${l.state}`);
    } catch (e) {
      if (!(e instanceof ReviewCtlError)) throw e;
      failed.push(`${url}: ${e.message}`);
    }
  }
  return withLedgerLock(ledger, () => {
    const rows = readLedger(ledger);
    const by = new Map(rows.map((r) => [r.url as string, r]));
    const added: string[] = [], asked: string[] = [];
    const at = timestamp();
    for (const url of urls) {
      let row = by.get(url);
      if (row && (POST_MERGE_STATUSES.has(row.status) || row.status === "delivery_abandoned")) {
        asked.push(url);
        continue;
      }
      const l = live.get(url);
      if (!l) continue;
      if (row && requestId && row.task_requests?.[task] === requestId) {
        asked.push(url);
        continue;
      }
      if (!row) {
        row = newRow(url, 50);
        // The task worker already judged, from the conversation, that this PR was asked of me (tasks.ts review).
        row.status = "queued";
        row.relevance = { verdict: "relevant", reason: `handed over by the worker of task ${task}`, by: "agent", at };
        row.intake = { mode: "task-request", reason: `requested in task ${task}`, source: TASK_SOURCE, scope: task, observed_at: at, base_sha: l.baseRefOid, head_sha: l.headRefOid, pr_updated_at: l.updatedAt };
        rows.push(row);
        by.set(url, row);
        added.push(url);
      } else if (l.state === "OPEN") {
        applyRequestedLive(row, l);
      }
      if (l.state === "OPEN" && row.relevance?.verdict !== "relevant") {
        row.relevance = { verdict: "relevant", reason: `handed over by the worker of task ${task}`, by: "agent", at };
        if (row.status === "candidate" || row.status === "dismissed") row.status = "queued";
      }
      if (!row.live || l.state !== "OPEN") applyLive(row, l);
      row.ask = { task, at };
      if (requestId) row.task_requests = { ...row.task_requests, [task]: requestId };
      asked.push(url);
    }
    writeLedger(ledger, rows);
    return { added, asked, failed, skipped };
  });
}

/** A task waiting on its PRs: settled once none of them is still owed a review. */
export function reviewVerdict(urls: string[], ledgerRows: Obj[]): string | null {
  const by = new Map(ledgerRows.map((r) => [r.url as string, r]));
  const verdicts: string[] = [];
  for (const url of urls) {
    const row = by.get(url);
    const verdict = row && settledReview(row);
    if (!verdict) return null;
    verdicts.push(`${url} ${verdict}`);
  }
  return verdicts.length ? verdicts.join(", ") : null;
}
