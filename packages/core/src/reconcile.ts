// One queue entry against the latest observation of the world, whatever state a crash or outage left it in.
// Proved in formal/Formal/Reconcile.lean; check-core.mjs compares the two.
import { holdSettles } from "./review-request.js";

export const MAX_ATTEMPTS = 3;
export const BACKOFF_MS = 10 * 60_000;

type Job = Record<string, any> & { url: string; state: "waiting" | "running" | "done" | "exhausted"; attempts: number; head: string; updated: string };
type Target = Record<string, any> & { url: string; head: string; updated: string };

const ciPart = (updated: string) => updated.slice(updated.indexOf("|") + 1);
/** When the PR activity part of the key happened; unparsable = never (not own). */
const actAt = (updated: string) => Date.parse(updated.slice(0, updated.indexOf("|"))) || Infinity;

/** A target with no job yet: fresh work with a full budget. */
export const freshJob = <T extends Target>(t: T, iso: string) => ({ ...t, state: "waiting" as const, attempts: 0, enqueued_at: iso });

/** Lean `step`: the entry after one sync. null = drop it (the plan re-adds a fresh job for a live target). */
export function reconcileJob<J extends Job>(job: J, t: Target | undefined, now: number, alive: (pid: number) => boolean, log: (event: object) => void = () => {}): { job: J | null; succeeded: boolean } {
  const iso = new Date(now).toISOString();
  // A worker still running keeps its slot; its exit is judged on a later tick.
  if (job.state === "running" && job.pid && alive(job.pid)) return { job, succeeded: false };
  if (!t) return { job: null, succeeded: job.state === "running" && job.exit_code === 0 };
  // A review that exited clean caused the only activity on its own PR (approval, comments) unless head or CI moved;
  // GitHub can show that activity only after the run settled, so activity no later than its finish is its own too.
  const ownAct = job.state === "running" || (!!job.finished_at && actAt(t.updated) <= Date.parse(job.finished_at));
  const ownWrite = !job.kind && job.exit_code === 0 && ownAct && t.head === job.head && ciPart(t.updated) === ciPart(job.updated);
  // A new head, PR activity or a CI outcome change is new work with a fresh budget.
  if (t.head !== job.head || (t.updated !== job.updated && !ownWrite)) return { job: null, succeeded: false };
  const base = ownWrite ? { ...job, updated: t.updated } : job;
  if (base.state === "running" && base.error === "worker_auth_unavailable")
    return { job: { ...base, pid: undefined, finished_at: iso, state: "waiting", attempts: Math.max(0, base.attempts - 1), next_at: undefined, error: undefined }, succeeded: false };
  if (base.state === "running" && base.exit_code !== 0 && base.rate_limited_until)
    return { job: { ...base, pid: undefined, finished_at: iso, state: "waiting", attempts: Math.max(0, base.attempts - 1), next_at: base.rate_limited_until, rate_limited_until: undefined }, succeeded: false };
  if (base.state === "running" && base.exit_code !== 0 && base.nudge_session)
    return { job: { ...base, pid: undefined, finished_at: iso, state: "waiting", attempts: Math.max(0, base.attempts - 1), next_at: undefined }, succeeded: false };
  if (base.state === "running") {
    const clean = base.exit_code === 0;
    const ok = holdSettles(!base.kind && !!(t.requested || t.editable), clean);
    if (clean && !ok) log({ event: "REQUESTED_HOLD", url: base.url, attempt: base.attempts, at: iso });
    return {
      job: { ...base, pid: undefined, finished_at: iso, state: ok ? "done" : base.attempts >= MAX_ATTEMPTS ? "exhausted" : "waiting", next_at: ok ? undefined : new Date(now + BACKOFF_MS).toISOString(), peer_ok: undefined },
      succeeded: ok,
    };
  }
  if (!base.kind && (t.requested || t.editable) && base.state === "done") {
    // A hold settled before the requested rule (or before the request arrived) is still a silent hold on a requested PR.
    return { job: { ...base, requested: t.requested, editable: t.editable, state: base.attempts >= MAX_ATTEMPTS ? "exhausted" : "waiting", next_at: undefined }, succeeded: false };
  }
  if ((base.kind === "authored" || base.kind === "judge") && base.state === "done") {
    // Still my turn at the same key: the verdict was transient (e.g. mergeable UNKNOWN) or never recorded, so the work is not done.
    const out = base.attempts >= MAX_ATTEMPTS;
    return { job: { ...base, state: out ? "exhausted" : "waiting", next_at: out ? undefined : new Date(now + BACKOFF_MS).toISOString() }, succeeded: false };
  }
  return { job: { ...base, priority: t.priority, scope: t.scope, evidence: t.evidence, requested: t.requested, editable: t.editable, members: t.members, error: t.error }, succeeded: false };
}
