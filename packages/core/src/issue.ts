import { issueFacts, issueStage } from "./stage.js";
type Row = Record<string, any>;
type Blocker = (issue: {
  state: string;
  labels: { name: string }[];
}) => string | null | undefined;
// Applies one Issue event to its row. Returns the next row, or null when the event is older than the row.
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
  const labels = i.labels.map((name: string) => ({ name }));
  const status = i.deleted
    ? "closed"
    : issueStage(issueFacts({ state: i.state, state_reason: i.state_reason, labels }));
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
    blocker:
      status === "triage"
        ? "awaiting triage"
        : status === "queued"
          ? (blocker({ state: i.state, labels }) ?? "waiting for a run slot")
          : null,
    live: {
      title: i.title,
      author: i.author,
      labels: i.labels,
      state: i.state,
      updated_at: i.updated_at,
    },
    history: history.slice(-50),
    last_synced_at: now,
  };
}
// The factory stage of an open Issue lives in the state store, not in GitHub labels (docs/state-store.md); the
// webhook copy of the labels alone left every stored stage at triage on the board. `stored` is the store item's label
// list (null when the store has no row): it is merged with the GitHub labels and the stage is recomputed.
export function withStoredLabels(
  row: Row | null,
  stored: unknown,
  blocker: Blocker,
) {
  if (
    !row ||
    row.kind !== "issue" ||
    row.live?.state !== "open" ||
    !Array.isArray(stored)
  )
    return row;
  const names = [
    ...new Set<string>([
      ...(row.live.labels || []).map((l: string | { name: string }) =>
        String(typeof l === "object" && l !== null ? (l.name ?? l) : l),
      ),
      ...stored.map(String),
    ]),
  ];
  // The factory's own pause (factory:held) reads as factory:paused, as on GitHub (src/state.mjs view).
  if (names.includes("factory:held") && !names.includes("factory:paused"))
    names.push("factory:paused");
  const labels = names.map((name) => ({ name }));
  const status = issueStage(issueFacts({ state: "open", labels }));
  return {
    ...row,
    status,
    blocker:
      status === "triage"
        ? "awaiting triage"
        : status === "queued"
          ? (blocker({ state: "open", labels }) ?? "waiting for a run slot")
          : null,
    live: { ...row.live, labels: names },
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
