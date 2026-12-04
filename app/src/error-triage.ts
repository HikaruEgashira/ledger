// Ledger `error` rows go to one top-priority triage job per error signature; known errors never reach an agent.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { UNAVAILABLE_RE } from "./reviewctl/core.ts";

const ROOT = resolve(import.meta.dir, "../..");
export const KNOWN_ERRORS = join(ROOT, "skills/doctor/references/known-errors.json");
export const TRIAGE_SKILL = "skills/doctor/SKILL.md";
/** Lower runs first: triage outranks every review, authored and task job. */
export const TRIAGE_PRIORITY = 0;
export const TRIAGE_PREFIX = "triage:";

export interface KnownError {
  id: string;
  pattern: string;
  handling: string;
}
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

export function readKnown(path = KNOWN_ERRORS): KnownError[] {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return [];
  }
}

/** Known id for `msg`, or null; sync already retries outage errors on its own. */
export function knownError(msg: string, known: KnownError[]): string | null {
  if (UNAVAILABLE_RE.test(msg)) return "outage";
  return known.find((k) => new RegExp(k.pattern, "i").test(msg))?.id ?? null;
}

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

export function errorTargets(rows: Row[], known: KnownError[] = readKnown()): TriageTarget[] {
  const groups = new Map<string, { members: string[]; error: string }>();
  for (const r of rows) {
    if (r.status !== "error" || r.live?.isDraft || (r.live?.state ?? "OPEN") !== "OPEN") continue;
    const msg = String(r.last_error ?? "");
    if (knownError(msg, known)) continue;
    const sig = signature(msg);
    const g = groups.get(sig) ?? { members: [], error: msg };
    g.members.push(r.url);
    groups.set(sig, g);
  }
  // The key is the signature alone: a new PR hitting the same cause joins the group instead of starting its own triage.
  return [...groups].map(([sig, g]) => ({
    url: TRIAGE_PREFIX + hash(sig),
    kind: "triage",
    scope: "triage",
    head: sig,
    updated: "",
    priority: TRIAGE_PRIORITY,
    members: g.members.sort(),
    error: g.error,
  }));
}

export function triagePrompt(t: { url: string; members?: string[]; error?: string }): string {
  return `Read ${TRIAGE_SKILL} and triage exactly this ledger error group (${t.url}), skipping the scan: last_error ${JSON.stringify(t.error ?? "")} on ${(t.members ?? []).join(" ")}. ` +
    "Diagnose the shared cause once, recover every listed row, and fix recurring causes in code. " +
    "Then add a deterministic entry for this error to skills/doctor/references/known-errors.json (id, pattern regex, handling) so it is never triaged again.";
}
