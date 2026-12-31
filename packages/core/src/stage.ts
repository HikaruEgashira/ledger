// Issue stage machine: the factory stage of an Issue derived from its GitHub state and its stored factory state. Shared
// by the local ledger and a host so both boards read the same stage for the same Issue.

export const ISSUE_STAGES = ["triage", "queued", "in_progress", "verifying", "human_required", "backlog", "completed", "closed"] as const;
export type IssueStage = (typeof ISSUE_STAGES)[number];

/** Factory state of an Issue as a host stores it. A host that also takes input as GitHub labels (a pause, a `done:` label)
 * sets the matching field itself, so no label name decides a stage here. */
export interface IssueFactoryState {
  /** What Triage decided; empty while Triage has not run. */
  intake?: "queued" | "backlog" | "duplicate" | null;
  /** Admitted, waiting for a run slot. */
  ready?: boolean | null;
  /** A run is working on it. */
  tracking?: boolean | null;
  /** A delivery that claims to complete it waits for verification. */
  evidence?: boolean | null;
  /** Paused by a person. */
  paused?: boolean | null;
  /** Held by the factory itself until the owner answers. */
  held?: boolean | null;
  /** A dependency or the environment blocks it. */
  blocked?: boolean | null;
  /** Triage asked the author for information. */
  needs_info?: boolean | null;
}

export interface IssueLike {
  state?: string;
  state_reason?: string | null;
  factory?: IssueFactoryState | null;
}

export function issueStage(issue: IssueLike): IssueStage {
  const f = issue.factory ?? {};
  if (issue.state === "closed") return issue.state_reason === "not_planned" || issue.state_reason === "duplicate" || f.intake === "duplicate" ? "closed" : "completed";
  if (f.evidence) return "verifying";
  if (f.paused || f.held || f.blocked || f.needs_info) return "human_required";
  if (f.intake === "backlog") return "backlog";
  if (f.tracking) return "in_progress";
  if (f.intake === "queued" || f.ready) return "queued";
  return "triage";
}
