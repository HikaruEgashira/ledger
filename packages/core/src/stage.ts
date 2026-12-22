// Issue stage machine: the factory stage of an Issue derived from its state and labels. Shared by the local ledger and
// a host so both boards read the same stage for the same Issue.

export const ISSUE_STAGES = ["triage", "queued", "in_progress", "verifying", "human_required", "backlog", "completed", "closed"] as const;
export type IssueStage = (typeof ISSUE_STAGES)[number];

// Structured facts the stage is derived from; no label name is read here.
export interface IssueFacts {
  state?: string;
  state_reason?: string | null;
  duplicate?: boolean;
  done?: boolean;
  held?: boolean;
  backlog?: boolean;
  tracking?: boolean;
  queued?: boolean;
}

export function issueStage(f: IssueFacts): IssueStage {
  if (f.state === "closed") return f.state_reason === "not_planned" || f.duplicate ? "closed" : "completed";
  if (f.done) return "verifying";
  if (f.held) return "human_required";
  if (f.backlog) return "backlog";
  if (f.tracking) return "in_progress";
  if (f.queued) return "queued";
  return "triage";
}

export interface IssueLike {
  state?: string;
  state_reason?: string | null;
  labels?: Array<string | { name?: string | null } | null>;
}

// The one place that reads GitHub label names: they become IssueFacts for issueStage.
export function issueFacts(issue: IssueLike): IssueFacts {
  const labels = new Set((issue.labels ?? []).map((l) => String((typeof l === "object" && l !== null ? l.name : l) ?? l).toLowerCase()));
  return {
    state: issue.state,
    state_reason: issue.state_reason,
    duplicate: labels.has("factory:duplicate"),
    done: [...labels].some((l) => l.startsWith("done:")),
    held: labels.has("factory:paused") || labels.has("factory:blocked") || labels.has("needs-info"),
    backlog: labels.has("factory:backlog") || labels.has("improvement:observation"),
    tracking: labels.has("factory:tracking") || labels.has("factory:in-progress"),
    queued: labels.has("factory:queued") || labels.has("ready-for-doing"),
  };
}
