import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { report } from "../../scripts/flow-efficiency.ts";
import { owedReview, resetJobs, stalled } from "../../skills/doctor/doctor.ts";
import { queueByMember, type Job } from "./queue.ts";

test("flow report clips touch time to the lead window and picks the earliest completion", () => {
  using db = new Database(":memory:");
  db.exec("create table logs(source,msg); create table pull_requests(key, pos, data)");
  const at = (min: number) => new Date(min * 60000).toISOString();
  for (const [event, min] of [["QUEUE_STARTED", 1], ["QUEUE_FAILED", 4], ["QUEUE_STARTED", 6], ["QUEUE_DONE", 12]] as const)
    db.query("insert into logs values ('serve',?)").run(JSON.stringify({ event, url: "pr", at: at(min) }));
  db.query("insert into pull_requests values ('pr', 0, jsonb(?))").run(JSON.stringify({ url: "pr", added_at: at(2), mergeable_at: at(10), approval: { verified_at: at(11) } }));
  expect(report(db)).toContain("0.10h / 0.13h = 75.00%");
  expect(report(db)).toContain("done_source={'mergeable_at': 1}");
  expect(report(db, "", at(9))).toContain("n=0");
});

test("doctor leaves recent jobs alone and clears retry blockers on revival", () => {
  const now = Date.parse("2026-01-01T12:00:00Z");
  const job = { state: "done", attempts: 3, peer_ok: true, exit_code: 1, finished_at: new Date(now).toISOString(), session_id: "abc" } as Job;
  expect(stalled(job, new Date(now - 3600000).toISOString(), now, 1000)).toBe(false);
  expect(stalled(undefined, null, now, 1000)).toBe(true);
  resetJobs({ pr: job }, ["pr"]);
  expect({ ...job } as Record<string,unknown>).toEqual({ state: "waiting", attempts: 0, session_id: "abc", finished_at: new Date(now).toISOString() });
});

test("doctor tracks post-merge recovery even with an old draft flag", () => {
  const live = { state: "MERGED", isDraft: true };
  expect(owedReview({ status: "recovering", live })).toBe(true);
  for (const status of ["queued", "error", "approval_pending_verification", "completed"])
    expect(owedReview({ status, live })).toBe(false);
  expect(owedReview({ status: "queued" })).toBe(true);
});

test("doctor uses enqueue age without next_at, honors scheduled retries and revives the whole delivery group", () => {
  const now = Date.parse("2026-01-04T00:00:00Z"), grace = 3600000;
  const old = new Date(now - 3 * 86400000).toISOString(), recent = new Date(now - 1000).toISOString();
  const group = { url: "delivery:abc", kind: "delivery", members: ["one", "two"], state: "waiting", attempts: 2, enqueued_at: old } as Job;
  const queue = { [group.url]: group };
  expect(stalled(group, old, now, grace)).toBe(true);
  for (const changes of [{ next_at: recent }, { enqueued_at: recent }, { finished_at: recent }, { rate_limited_until: recent }])
    expect(stalled({ ...group, ...changes }, old, now, grace)).toBe(false);
  expect(queueByMember(queue).get("one")).toBe(group);
  expect(queueByMember(queue).get("two")).toBe(group);
  Object.assign(group, { state: "running", pid: process.pid });
  resetJobs(queue, ["one", "two"]);
  expect(group.state).toBe("running");
  Object.assign(group, { state: "exhausted" });
  resetJobs(queue, ["one", "two"]);
  expect(group).toMatchObject({ state: "waiting", attempts: 0 });
  expect(group.pid).toBeUndefined();
});
