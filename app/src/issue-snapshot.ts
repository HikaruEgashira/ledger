import {collectRepo} from "@hikae/ledger-core/issueObservation";
import {DAY, HOUR, dayStart, issueBuckets, type Issue} from "@hikae/ledger-core/issueMetrics";
import {localConfig, org} from "./lib/org.ts";
import {loadScopes} from "./review-poller.ts";
import {glob} from "../../packages/core/src/review-target.ts";
import {storeDb} from "./lib/store.ts";

async function readGitHub(args: string[], body?: object) {
  const config = localConfig();
  if (!config.ghtkn_read_app) throw new Error("Issue reader is not configured");
  const proc = Bun.spawn([config.gh_path ?? "gh", "api", ...args], {
    timeout:60000,
    env: {...process.env, GHTKN_APP:config.ghtkn_read_app},
    stdin: body ? new Blob([JSON.stringify(body)]) : "ignore", stdout:"pipe", stderr:"ignore",
  });
  const [status, result] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
  if (status !== 0) throw new Error("GitHub Issue observation failed");
  return JSON.parse(result);
}

async function observe(owner: string, until: number) {
  const start = dayStart(until) - 30 * DAY;
  const scopes = loadScopes(localConfig());
  const includes = scopes.map(scope => {
    return (repo:string) => (!scope.repo || scope.repo === repo) && (!scope.repos?.length || scope.repos.includes(repo)) &&
      !scope.exclude_repos?.includes(repo) && !(scope.exclude_repo_patterns ?? []).some(pattern => glob(pattern, repo));
  });
  const pages = await readGitHub(["--paginate","--slurp","orgs/"+owner+"/repos?per_page=100"]);
  const repositories = new Set<string>();
  for (const page of pages) for (const r of page) {
    if (r.owner.login.toLowerCase() === owner.toLowerCase() && !r.archived && !r.disabled && r.has_issues && includes.some(matches => matches(r.full_name))) repositories.add(r.full_name);
  }
  const issues = new Map<string, Issue>(), missing: string[] = [];
  for (const repo of repositories) {
    try {
      const records = await collectRepo(repo, "", start, (_path, _token, body) => readGitHub(["graphql","--input","-"],body));
      for (const [id, issue] of records) issues.set(id, issue);
    } catch { missing.push(repo); }
  }
  const covered = repositories.size - missing.length, measured = !missing.length || covered > 0;
  return {schema:1, owners:[owner], start, until, repositories:repositories.size, covered,
    ownerCoverage:{[owner]:{repositories:repositories.size,covered}}, complete:!missing.length, missing, missingOwners:[],
    daily:measured ? issueBuckets([...issues.values()],start,until,DAY) : null,
    hourly:measured ? issueBuckets([...issues.values()],start,until,HOUR) : null};
}

let pending: Promise<void> | undefined, next = 0, failed = false;
export async function issueSnapshot() {
  const owner = org(), db = storeDb(), now = Date.now();
  db.exec("CREATE TABLE IF NOT EXISTS issue_snapshots (owner TEXT PRIMARY KEY, observed INTEGER NOT NULL, snapshot TEXT NOT NULL)");
  const read = () => db.query("SELECT observed,snapshot FROM issue_snapshots WHERE owner=?").get(owner) as {observed:number,snapshot:string}|null;
  let cached = read();
  const cachedSnapshot = cached && JSON.parse(cached.snapshot);
  const legacyAges = cachedSnapshot?.daily?.some((row: {ageDays?: {q1?:number|null}}) => row.ageDays?.q1 === undefined);
  if (!pending && now >= next && (!cached || legacyAges || now - cached.observed >= HOUR)) {
    next = now + 5 * 60000;
    pending = observe(owner, now).then(snapshot => {
      db.query(`INSERT INTO issue_snapshots(owner, observed, snapshot) VALUES (?,?,?)
        ON CONFLICT(owner) DO UPDATE SET observed=excluded.observed, snapshot=excluded.snapshot
        WHERE excluded.observed > issue_snapshots.observed`).run(owner, now, JSON.stringify(snapshot));
      failed = false;
    }).catch(() => { failed = true; }).finally(() => { pending = undefined; });
  }
  if (!cached && pending) { await pending; cached = read(); }
  if (!cached) throw new Error("Issue snapshot unavailable");
  return {...JSON.parse(cached.snapshot), refreshFailed:failed};
}
