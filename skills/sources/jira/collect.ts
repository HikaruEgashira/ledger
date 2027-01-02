// Collects what SOURCE.md "Collect" describes: unfinished issues that are new or moved, and open tasks Jira reports as done.
import { type CollectIo, type Collected, type CollectedItem, type CollectPlan } from "../../../app/src/lib/collector.ts";

interface Issue { key: string; fields?: { summary?: string; updated?: string; status?: { name?: string }; assignee?: { displayName?: string } | null } }
export function parseIssues(raw: string): { issues: Issue[]; next?: string } {
  const o = JSON.parse(raw), d = o.data ?? o, issues = Array.isArray(d.issues) ? d.issues : d.issues?.nodes;
  if (!Array.isArray(issues)) throw new Error("unexpected Jira search result");
  const next = d.nextPageToken ?? d.issues?.nextPageToken;
  if (!next && (d.isLast ?? d.issues?.isLast) === false) throw new Error("Jira has more issues but gave no next page");
  return { issues, next: next || undefined };
}
/** Jira prints `+0900`; ISO wants `+09:00`. */
export const isoOf = (at: string): string => new Date(at.replace(/([+-]\d\d)(\d\d)$/, "$1:$2")).toISOString();

export async function collect(plan: CollectPlan, io: CollectIo): Promise<Collected> {
  if (!plan.backfill_from) return { items: [] };
  const sites = JSON.parse(await io.call("getAccessibleAtlassianResources", {})), list = sites.data?.resources ?? sites.resources ?? sites;
  const site = (Array.isArray(list) ? list : []).find((s: any) => s.url);
  const cloudId = site?.cloudId ?? site?.id;
  if (!cloudId) throw new Error("no accessible Jira site");
  const search = async (jql: string, fields: string[]): Promise<Issue[]> => {
    const all: Issue[] = [];
    let after: string | undefined;
    do {
      const page = parseIssues(await io.call("searchJiraIssuesUsingJql", { cloudId, jql, fields, maxResults: 100, ...(after ? { nextPageToken: after } : {}) }));
      all.push(...page.issues);
      after = page.next;
    } while (after);
    return all;
  };
  const fields = ["summary", "status", "assignee", "updated"];
  const mine = await search("assignee = currentUser() AND statusCategory != Done", fields);
  const asked = await search("reporter = currentUser() AND statusCategory != Done", fields);
  const own = new Set(mine.map((i) => i.key)), taken = new Set<string>(), items: CollectedItem[] = [];
  const add = (issue: Issue, axis: "review" | "respond", person?: string) => {
    const url = `${site.url.replace(/\/$/, "")}/browse/${issue.key}`, f = issue.fields ?? {};
    if (taken.has(issue.key) || !f.updated || io.excluded(`jira:${issue.key}`)) return;
    taken.add(issue.key);
    const activity = isoOf(f.updated), known = io.known(url);
    if (known && !(Date.parse(activity) > Date.parse(known.activity))) return;
    const assignee = f.assignee?.displayName ?? "";
    items.push({ axis, url, title: f.summary ?? issue.key, counterpart: assignee, activity, ball: axis === "review" || own.has(issue.key) || !assignee ? "mine" : "theirs", summary: `${f.status?.name ?? ""}: ${f.summary ?? ""}`, ...(person ? { for: person } : {}) });
  };
  for (const i of mine) add(i, "review");
  for (const i of asked) add(i, "respond");
  for (const p of plan.people) for (const i of await search(`assignee = "${p.id}" AND statusCategory != Done`, fields)) add(i, "review", p.name);

  const done = async (keys: string[]): Promise<string[]> => {
    if (!keys.length) return [];
    try {
      return (await search(`key in (${keys.join(",")}) AND statusCategory = Done`, ["status"])).map((i) => i.key);
    } catch (e) {
      // One deleted or hidden key fails the whole search, so halve it down to that key.
      if (!/does not exist|permission|400/i.test(String(e))) throw e;
      if (keys.length === 1) return [];
      const half = keys.length >> 1;
      return [...await done(keys.slice(0, half)), ...await done(keys.slice(half))];
    }
  };
  const ended: string[] = [], open = plan.open ?? [];
  for (let i = 0; i < open.length; i += 100) ended.push(...await done(open.slice(i, i + 100)));
  return { items, ended };
}
