// Issue stage machine: the factory stage of an Issue derived from its state and labels. Shared by the local ledger and
// a host so both boards read the same stage for the same Issue.

export const ISSUE_STAGES = ["triage", "queued", "in_progress", "verifying", "human_required", "backlog", "completed", "closed"] as const;
export type IssueStage = (typeof ISSUE_STAGES)[number];

export interface IssueLike {
  state?: string;
  state_reason?: string | null;
  labels?: Array<string | { name?: string | null } | null>;
}

export function issueStage(issue: IssueLike): IssueStage {
  const labels = new Set((issue.labels ?? []).map((l) => String((typeof l === "object" && l !== null ? l.name : l) ?? l).toLowerCase()));
  if (issue.state === "closed") return issue.state_reason === "not_planned" || issue.state_reason === "duplicate" || labels.has("factory:duplicate") ? "closed" : "completed";
  if ([...labels].some((l) => l.startsWith("done:"))) return "verifying";
  if (labels.has("factory:paused") || labels.has("factory:blocked") || labels.has("needs-info")) return "human_required";
  if (labels.has("factory:backlog") || labels.has("improvement:observation")) return "backlog";
  if (labels.has("factory:tracking") || labels.has("factory:in-progress")) return "in_progress";
  if (labels.has("factory:queued") || labels.has("ready-for-doing")) return "queued";
  return "triage";
}
