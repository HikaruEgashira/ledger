import { issueStage, type IssueFactoryState, type IssueStage } from "./stage.js";
type Row = Record<string, any>;
type Waiting = {
  state: string;
  /** GitHub labels, for display. The stage does not depend on them. */
  labels: { name: string }[];
  factory: IssueFactoryState;
};
type Blocker = (issue: Waiting) => string | null | undefined;
const labelObjects = (labels: (string | { name: string })[] | undefined) =>
  (labels ?? []).map((l) => ({ name: String(typeof l === "object" && l !== null ? (l.name ?? "") : l) }));
const waitReason = (status: IssueStage, issue: Waiting, blocker: Blocker) =>
  status === "triage"
    ? "awaiting triage"
    : status === "queued"
      ? (blocker(issue) ?? "waiting for a run slot")
      : null;
// Applies one Issue event to its row. Returns the next row, or null when the event is older than the row.
// `data.issue.factory` is the factory state the host knows with the event; without it the row keeps the state it had.
export function applyIssue(
  row: Row | null,
  data: Row,
  now: string,
  blocker: Blocker,
) {
  const i = data.issue;
  if (
    row?.live?.updated_at &&
    i.updated_at &&
    i.updated_at < row.live.updated_at
  )
    return null;
  const factory: IssueFactoryState = i.factory ?? row?.live?.factory ?? {};
  const status = i.deleted
    ? "closed"
    : issueStage({ state: i.state, state_reason: i.state_reason, factory });
  const history = [...(row?.history || [])];
  if (row?.status !== status)
    history.push({ status, at: now, event: data.conclusion });
  return {
    schema_version: 1,
    kind: "issue",
    repository: data.repository.full_name,
    number: i.number,
    url: i.url,
    status,
    added_at: row?.added_at || i.created_at || now,
    started_at:
      row?.started_at ??
      (["in_progress", "verifying"].includes(status) ? now : null),
    completed_at: status === "completed" ? i.closed_at || now : null,
    blocker: waitReason(status, { state: i.state, labels: labelObjects(i.labels), factory }, blocker),
    live: {
      title: i.title,
      author: i.author,
      labels: i.labels,
      factory,
      state: i.state,
      updated_at: i.updated_at,
    },
    history: history.slice(-50),
    last_synced_at: now,
  };
}
// The factory state of an open Issue lives in the host's state store, not in the webhook (docs/state-store.md of the
// host), so a row built from events alone stays at triage. `stored` is the state the store holds (null when it has no
// row): its fields replace those of the row, and the stage is recomputed.
export function withStoredState(
  row: Row | null,
  stored: IssueFactoryState | null | undefined,
  blocker: Blocker,
) {
  if (
    !row ||
    row.kind !== "issue" ||
    row.live?.state !== "open" ||
    !stored ||
    typeof stored !== "object" ||
    Array.isArray(stored)
  )
    return row;
  const factory: IssueFactoryState = { ...row.live.factory, ...stored };
  const status = issueStage({ state: "open", factory });
  return {
    ...row,
    status,
    blocker: waitReason(status, { state: "open", labels: labelObjects(row.live.labels), factory }, blocker),
    live: { ...row.live, factory },
  };
}
// Board card for an Issue row, in the same shape as toCard() so the Web UI renders it in the same columns.
export function toIssueCard(row: Row) {
  return {
    kind: "issue",
    url: row.url,
    repository: row.repository,
    pr_number: row.number,
    status: row.status,
    priority: null,
    title: row.live?.title ?? null,
    author: row.live?.author ?? null,
    action: row.blocker ?? null,
    last_error: null,
    labels: row.live?.labels ?? [],
    updated_at: row.last_synced_at ?? null,
    added_at: row.added_at ?? null,
    started_at: row.started_at ?? null,
    approved_at: null,
    changes_requested_at: null,
    merged_at: null,
    completed_at: row.completed_at ?? null,
    queue: null,
  };
}
