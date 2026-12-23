import type { ProductionAction } from "../src/deliveryctl.ts";
export type Kind = "review" | "authored" | "issue";
export interface Card {
  kind?: Kind;
  production_action?: ProductionAction;
  close_failure?: ReturnType<typeof import("../src/authored-prs.ts").closeFailure>;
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

export function productionSummary(action: ProductionAction): string {
  const describe = (e: string | Record<string, unknown>) => typeof e === "string" ? e :
    [e.observed_at, e.type, e.status, e.severity, e.phase, e.strategy].filter(Boolean).join(" · ");
  return action.details.map(({ url, detail: d }) => [
    url, d.environment + " · " + d.workflow + " · " + (d.release_id ?? d.merge) + (d.attempt ? "/" + d.attempt : ""),
    "マージ " + d.merge, d.release_commit && "リリース " + d.release_commit,
    (typeof d.event === "string" ? "理由 " : "発生時 ") + describe(d.event), d.latest && describe(d.latest) !== describe(d.event) && "最新の証跡 " + describe(d.latest),
    "承認済み復旧手順 (" + d.recovery.preferred_strategy + ")", ...d.recovery.procedure,
    "検証", ...d.recovery.verification,
    d.recovery.human_boundaries.length && "本人の判断が必要な条件 " + d.recovery.human_boundaries.join(", "),
  ].filter(Boolean).join("\n")).join("\n\n");
}
