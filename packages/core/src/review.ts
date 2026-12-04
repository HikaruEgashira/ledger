import { ALL_STATUSES, PRE_MERGE, invalidate } from "./pr.js";

// Persisted rows accept historical and host-specific extension fields.
type Row = Record<string, any>;
const statuses = new Set<string>(ALL_STATUSES);
const SCHEMA_VERSION = 1;
const DIRECT_PRIORITY = 50;
const SCOPE_PRIORITY = 50;
export const RELEASE_WAITING = new Set([
  "merged_waiting_release",
  "release_in_progress",
]);
// Applies one release signal to a merged row. Returns the next row, or null when nothing is recorded.
export function applyRelease(
  row: Row | null,
  data: Row,
  now = new Date().toISOString(),
) {
  if (
    !row ||
    !RELEASE_WAITING.has(row.status) ||
    row.repository !== data.repository.full_name
  )
    return null;
  const rel = data.release,
    merge = row.delivery?.merge || {};
  const signal = {
    source: rel.source,
    sha: rel.sha,
    id: rel.id,
    url: rel.url,
    at: now,
  };
  if (rel.state === "success" && rel.sha && rel.sha === merge.merge_commit_sha)
    return completeRelease(
      row,
      { ...signal, reason: "deploy-includes-merge" },
      now,
    );
  if (
    row.status === "release_in_progress" &&
    row.delivery?.release?.sha === rel.sha &&
    rel.state !== "success"
  )
    return null;
  return {
    ...row,
    status: "release_in_progress",
    last_synced_at: now,
    delivery: {
      ...(row.delivery || {}),
      release: { ...signal, state: rel.state },
    },
  };
}
export function completeRelease(
  row: Row,
  release: Row,
  now = new Date().toISOString(),
) {
  return {
    ...row,
    status: "completed",
    last_synced_at: now,
    delivery: {
      ...(row.delivery || {}),
      release,
      completed_at: now,
      completion_reason: release.reason,
    },
  };
}
// A row needs a review run when it newly became queued, or is queued for a head it has not been queued for.
export const needsReview = (before: Row | null, next: Row | null) =>
  next?.status === "queued" &&
  (before?.status !== "queued" ||
    before?.live?.head_sha !== next.live?.head_sha);
const live = (row: Row, pr: Row, now: string): Row => ({
  ...row,
  live: {
    ...(row.live || {}),
    title: pr.title,
    author: { login: pr.author },
    head_sha: pr.head_sha,
    draft: pr.draft,
    state: pr.state,
  },
  last_synced_at: now,
});
// The periodic review sweep needs these to mint a token for the row's repository.
function ids(row: Row, data: Row) {
  if (Number.isSafeInteger(data.repository?.id))
    row.repository_id = data.repository.id;
  if (Number.isSafeInteger(data.installation_id))
    row.installation_id = data.installation_id;
  return row;
}
// A changed head or a return to draft invalidates review evidence, as the local sync's HEAD_CHANGED / DRAFTED do:
// the row returns to queued and an existing approval awaits re-verification.

// Applies one event to a row (or null when untracked). Returns the next row, or null when nothing is recorded.
export function applyReview(
  row: Row | null,
  data: Row,
  now = new Date().toISOString(),
) {
  const pr = data.pr,
    action = data.conclusion;
  if (action === "ci_completed") {
    if (!row || row.live?.head_sha !== pr.head_sha) return null;
    // A review in flight may have seen CI pending: record the completion so its publish does not park the row.
    if (row.status === "queued")
      return {
        ...row,
        ci_completed: { at: now, head_sha: pr.head_sha, label: data.label },
        last_synced_at: now,
      };
    if (row.status !== "waiting_ci") return null;
    return invalidate({ ...row, last_synced_at: now }, "CI_COMPLETED");
  }
  if (!row) {
    if (pr.state !== "open") return null;
    if (action === "review_requested")
      return ids(
        live(
          {
            schema_version: SCHEMA_VERSION,
            repository: data.repository.full_name,
            pr_number: pr.number,
            url: pr.url,
            status: "queued",
            priority: DIRECT_PRIORITY,
            added_at: now,
            source: "webhook",
            review_request: { active: true, requested_at: now },
          },
          pr,
          now,
        ),
        data,
      );
    if (!data.scope || pr.draft) return null;
    return ids(
      live(
        {
          schema_version: SCHEMA_VERSION,
          repository: data.repository.full_name,
          pr_number: pr.number,
          url: pr.url,
          status: "queued",
          priority: SCOPE_PRIORITY,
          added_at: now,
          source: "webhook",
          scope: data.scope,
        },
        pr,
        now,
      ),
      data,
    );
  }
  let next = live(row, pr, now);
  if (data.scope && !row.scope) next.scope = data.scope;
  ids(next, data);
  const headChanged = row.live?.head_sha && row.live.head_sha !== pr.head_sha;
  if (action === "review_requested") {
    next.review_request = {
      ...(row.review_request || {}),
      active: true,
      requested_at: now,
    };
    if (row.status === "closed" && pr.state === "open")
      next = invalidate(next, "REQUESTED");
  } else if (action === "review_request_removed") {
    next.review_request = {
      ...(row.review_request || {}),
      active: false,
      removed_at: now,
    };
  } else if (action === "closed") {
    if (pr.merged) {
      if (PRE_MERGE.has(row.status)) next.status = "merged_waiting_release";
      next.delivery = {
        ...(row.delivery || {}),
        merge: {
          merged_at: pr.merged_at || now,
          ...(pr.merge_commit_sha
            ? { merge_commit_sha: pr.merge_commit_sha }
            : {}),
        },
      };
    } else if (PRE_MERGE.has(row.status)) next.status = "closed";
  } else if (action === "reopened") {
    if (row.status === "closed") next = invalidate(next, "REOPENED");
  } else if (action === "converted_to_draft") {
    if (PRE_MERGE.has(row.status) && row.status !== "queued")
      next = invalidate(next, "DRAFTED");
  } else if (
    action === "synchronize" &&
    headChanged &&
    PRE_MERGE.has(row.status) &&
    row.status !== "queued"
  ) {
    next = invalidate(next, "HEAD_CHANGED");
  }
  if (!statuses.has(next.status))
    throw new Error("Invalid ledger status: " + next.status);
  return next;
}
// Same projection as the local ledger's toCard(), so its Web UI reads these rows unchanged.
export function toReviewCard(row: Row) {
  return {
    kind: "review",
    url: row.url,
    repository: row.repository,
    pr_number: row.pr_number,
    status: row.status,
    priority: row.priority ?? null,
    title: row.live?.title ?? null,
    author: row.live?.author?.login ?? null,
    action: row.decision?.action ?? null,
    last_error: row.last_error ?? null,
    updated_at: row.last_synced_at ?? null,
    added_at: row.added_at ?? null,
    approved_at: row.approval?.approved_at ?? null,
    changes_requested_at: row.change_request?.submitted_at ?? null,
    merged_at: row.delivery?.merge?.merged_at ?? null,
    completed_at: row.delivery?.completed_at ?? null,
    queue: null,
  };
}

// Owner answers. A row the reviewer could not settle (human_required) or sent back (changes_requested) is a pending
// decision in the local ledger's /api/decisions shape; the owner's answer is recorded as an owner correction.
export const ANSWERABLE = new Set(["human_required", "changes_requested"]);
export const OPTIONS = ["Approve", "Request changes", "Retry", "Hold"];
const held = (row: Row) =>
  row.owner_answer?.choice === "Hold" &&
  row.owner_answer.head_sha === row.live?.head_sha;
export function decisionCard(row: Row | null, history: unknown[] = []) {
  if (!row || !ANSWERABLE.has(row.status)) return null;
  return {
    url: row.url,
    repository: row.repository,
    pr_number: row.pr_number,
    title: row.live?.title ?? "",
    head: row.live?.head_sha ?? null,
    reason: row.decision?.reason || row.status,
    asked_at: row.decision?.reviewed_at || row.last_synced_at || null,
    held: held(row),
    question: row.decision?.summary || row.status,
    options: OPTIONS,
    ...ownerView(row.decision?.owner_view),
    history,
  };
}
// The summarizer's Japanese view of a decision (scripts/summarizer.py), only when it kept every machine choice id;
// otherwise the card carries no view and the UI shows the English question and the ids.
function ownerView(view: Row | undefined) {
  const decision = view?.decisions?.[0];
  if (
    typeof view?.summary_ja !== "string" ||
    typeof decision?.question_ja !== "string" ||
    !Array.isArray(decision.options)
  )
    return {};
  const labels = Object.fromEntries(
    decision.options
      .filter(
        (o: Row) => OPTIONS.includes(o?.id) && typeof o.label_ja === "string",
      )
      .map((o: Row) => [
        o.id,
        {
          label: o.label_ja,
          description:
            typeof o.description_ja === "string" ? o.description_ja : "",
        },
      ]),
  );
  return {
    summary_ja: view.summary_ja,
    question_ja: decision.question_ja,
    option_labels: labels,
    summary_model: view.model ?? null,
  };
}
const TARGET: Record<string, [string, string]> = {
  Approve: ["ready_to_approve", "approve"],
  "Request changes": ["changes_requested", "request_changes"],
};
// The next row and its history record for one owner answer, or a message string when the answer does not apply.
export function answerRow(
  row: Row | null,
  {
    head,
    choice,
    custom,
  }: { head?: unknown; choice?: unknown; custom?: unknown } = {},
  by: string,
  now = new Date().toISOString(),
) {
  if (!row || !ANSWERABLE.has(row.status))
    return "The row is not waiting for the owner.";
  if (typeof head !== "string" || head !== row.live?.head_sha)
    return "The PR moved; reload.";
  if (typeof choice !== "string" || !choice.trim() || choice.length > 2000)
    return "Invalid answer.";
  const free = custom === true;
  if (!free && !OPTIONS.includes(choice)) return "Invalid answer.";
  const answer = {
    choice: free ? "Other" : choice,
    note: free ? choice.trim() : null,
    head_sha: head,
    by,
    at: now,
  };
  let next: Row;
  if (!free && TARGET[choice]) {
    const [status, action] = TARGET[choice]!;
    next = {
      ...row,
      status,
      last_synced_at: now,
      decision: {
        ...(row.decision || {}),
        action,
        reason: "owner-correction",
        corrected_from: row.decision?.action ?? null,
      },
    };
  } else if (!free && choice === "Hold") {
    next = { ...row, last_synced_at: now };
  } else {
    // Retry, or a free-text answer the next review reads: back to queued for the same head.
    next = invalidate({ ...row, last_synced_at: now }, "OWNER_ANSWERED");
  }
  next.owner_answer = answer;
  const d = row.decision;
  const record = {
    kind: "owner_correction",
    url: row.url,
    repository: row.repository,
    pr_number: row.pr_number,
    head_sha: head,
    at: now,
    by,
    choice: answer.choice,
    note: answer.note,
    from_status: row.status,
    to_status: next.status,
    prior_decision: d
      ? {
          action: d.action ?? null,
          reason: d.reason ?? null,
          summary: d.summary ?? null,
          run_url: d.run_url ?? null,
        }
      : null,
    evidence_sha256: row.evidence_sha256 ?? null,
  };
  return { next, record };
}
