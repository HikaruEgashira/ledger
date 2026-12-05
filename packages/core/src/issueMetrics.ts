// Snapshot cutoff and bucket ends are exclusive. GitHub timeline order breaks ties within a second.
export const HOUR = 3_600_000, DAY = 24 * HOUR;
const JST = 9 * HOUR;
export const dayStart = (at: number) => Math.floor((at + JST) / DAY) * DAY - JST;
export type IssueEvent = {id: string, at: number, state: 'OPEN' | 'CLOSED', reason?: string | null};
type Change = {at: number, kind: 'created' | 'reopened' | 'closed', firstHours?: number, reason?: string | null};
export type Issue = {id: string, created: number, changes: Change[]};

export function issueTransitions(id: string, created: number, events: IssueEvent[]): Issue {
  if (!id || !Number.isFinite(created)) throw new Error('Missing issue identity or creation time');
  let open = true, previouslyClosed = false;
  const changes: Change[] = [{at: created, kind: 'created'}];
  const seen = new Set<string>();
  for (const event of [...events].sort((a, b) => a.at - b.at)) {
    if (!event.id || !Number.isFinite(event.at) || event.at < created) throw new Error('Invalid issue event');
    if (seen.has(event.id)) continue;
    seen.add(event.id);
    if (open === (event.state === 'OPEN')) continue;
    open = !open;
    if (open) changes.push({at: event.at, kind: 'reopened'});
    else {
      const close: Change = {at: event.at, kind: 'closed', reason:event.reason?.toUpperCase()};
      if (!previouslyClosed) close.firstHours = (event.at - created) / HOUR;
      changes.push(close);
      previouslyClosed = true;
    }
  }
  return {id, created, changes};
}

function distribution(values: number[], box = false) {
  values.sort((a, b) => a - b);
  function quantile(p: number) {
    if (!values.length) return null;
    const i = (values.length - 1) * p, lo = values[Math.floor(i)]!, hi = values[Math.ceil(i)]!;
    return Number((lo + (hi - lo) * (i % 1)).toFixed(4));
  }
  return {median: quantile(0.5), p90: quantile(0.9),
    ...(box && {min: quantile(0), q1: quantile(0.25), q3: quantile(0.75), max: quantile(1)})};
}

// Replay each transition once per series. Age always starts at creation, including after a reopen.
export function issueBuckets(issues: Issue[], start: number, until: number, width: number) {
  if (![start, until, width].every(Number.isFinite) || width <= 0 || until < start) throw new Error('Invalid window');
  const events = issues.flatMap(issue => issue.changes.map(change => ({...change, id: issue.id, createdAt: issue.created})))
    .sort((a, b) => a.at - b.at);
  const open = new Map<string, number>();
  let index = 0;
  const rows = [];
  for (let at = start; at < until; at += width) {
    const end = Math.min(at + width, until), hours: number[] = [];
    const counts = {created: 0, reopened: 0, closed: 0};
    let completed = 0, missingReason = 0;
    while (index < events.length && events[index]!.at < end) {
      const event = events[index++]!;
      if (event.kind === 'closed') open.delete(event.id);
      else open.set(event.id, event.createdAt);
      if (event.at < at) continue;
      counts[event.kind]++;
      if (event.kind === 'closed') {
        if (event.reason === 'COMPLETED') completed++;
        else if (!event.reason) missingReason++;
      }
      if (event.firstHours !== undefined) hours.push(event.firstHours);
    }
    rows.push({start: at, end, ...counts, completed: missingReason ? null : completed, net: counts.created + counts.reopened - counts.closed,
      open: open.size, ageDays: distribution(Array.from(open.values(), created => (end - created) / DAY), true),
      first: hours.length, firstHours: distribution(hours)});
  }
  return rows;
}
