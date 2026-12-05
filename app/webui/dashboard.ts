export type Kind = "review" | "authored" | "issue";
export interface Card {
  kind?: Kind;
  url: string;
  repository: string;
  pr_number: number;
  status: string;
  priority: number | null;
  title: string | null;
  author: string | null;
  action: string | null;
  last_error: string | null;
  updated_at: string | null;
  added_at: string | null;
  approved_at: string | null;
  changes_requested_at: string | null;
  merged_at: string | null;
  completed_at: string | null;
  queue?: { state: "waiting" | "running" | "done" | "exhausted"; attempts: number; started_at: string | null; next_at: string | null } | null;
}
