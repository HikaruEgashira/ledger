// Ledger `error` rows go to one top-priority triage job per error signature; known errors never reach an agent.
import { KNOWN_ERRORS, knownError, type KnownError } from "./known-errors.ts";
import { skillRef } from "./lib/extensions.ts";

export const TRIAGE_SKILL = "skills/doctor/SKILL.md";
/** Lower runs first: triage outranks every review, authored and task job. */
export const TRIAGE_PRIORITY = 0;
export const TRIAGE_PREFIX = "triage:";

export interface TriageTarget {
  url: string;
  kind: "triage";
  scope: "triage";
  head: string;
  updated: string;
  priority: number;
  /** Ledger rows sharing this signature, triaged together in one run. */
  members: string[];
  /** One raw last_error of the group, for the prompt. */
  error: string;
}
type Row = Record<string, any>;

/** Deterministic error class: the PR-specific parts (URLs, SHAs, numbers, quoted values) are masked so one cause yields one key. */
export function signature(msg: string): string {
  return msg
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, "<url>")
    .replace(/\b[0-9a-f]{7,40}\b/g, "<sha>")
    .replace(/(["'`])(?:(?!\1).)*\1/g, "<q>")
    .replace(/\d+/g, "<n>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

const hash = (s: string) => new Bun.CryptoHasher("sha1").update(s).digest("hex").slice(0, 12);

export function errorTargets(rows: Row[], known: KnownError[] = KNOWN_ERRORS): TriageTarget[] {
  const corrections: TriageTarget[] = [];
  const groups = new Map<string, { members: string[]; error: string }>();
  for (const r of rows) {
    if (r.status === "merged_waiting_release" && r.delivery?.missing_workflow &&
        !r.delivery.plan_correction && !r.delivery.receipts?.length) {
      const key = hash(JSON.stringify([r.url, r.approval?.delivery_plan_sha256]));
      corrections.push({ url: TRIAGE_PREFIX + "replan:" + key, kind: "triage", scope: "triage", head: key,
        updated: "", priority: TRIAGE_PRIORITY, members: [r.url], error: "missing release workflow" });
      continue;
    }
    if (r.status !== "error" || r.live?.isDraft || (r.live?.state ?? "OPEN") !== "OPEN") continue;
    const msg = String(r.last_error ?? "");
    if (knownError(r, known)) continue;
    const sig = signature(msg);
    const g = groups.get(sig) ?? { members: [], error: msg };
    g.members.push(r.url);
    groups.set(sig, g);
  }
  // The key is the signature alone: a new PR hitting the same cause joins the group instead of starting its own triage.
  return corrections.concat([...groups].map(([sig, g]): TriageTarget => ({
    url: TRIAGE_PREFIX + hash(sig),
    kind: "triage",
    scope: "triage",
    head: sig,
    updated: "",
    priority: TRIAGE_PRIORITY,
    members: g.members.sort(),
    error: g.error,
  })));
}

export function triagePrompt(t: { url: string; members?: string[]; error?: string }): string {
  if (t.url.startsWith(TRIAGE_PREFIX + "replan:"))
    return `Read ${skillRef("skills/review-ledger-prs/SKILL.md")} and its delivery-lifecycle reference. ` +
      `For ${t.members?.[0]} only, verify the missing release workflow against the repository. ` +
      "Use deliveryctl.ts replan once only with evidence of the correct path. Keep the approved environment and monitoring and recovery requirements. Do not edit the ledger directly.";
  return `Read ${skillRef(TRIAGE_SKILL)} and triage exactly this ledger error group (${t.url}), skipping the scan: last_error ${JSON.stringify(t.error ?? "")} on ${(t.members ?? []).join(" ")}. ` +
    "Diagnose the shared cause once, recover every listed row, and fix recurring causes in code. " +
    "Then add a deterministic predicate for this error to app/src/known-errors.ts (id, handling, match over the row) with a case in known-errors.test.ts, so it is never triaged again.";
}
