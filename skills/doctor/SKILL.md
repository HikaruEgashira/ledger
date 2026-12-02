---
name: doctor
description: Scan review-factory for work that is stuck but should run (exhausted or dead queue jobs, stopped launchd services, expired Claude login) and recover it. Use when a PR or task "leaked", the queue looks stalled, or after a login/network outage.
---

# Doctor

Run from the repository root. Scripts need `dangerouslyDisableSandbox` (launchctl and other processes are hidden in the sandbox).

## Scan

`python3 -I skills/doctor/doctor.py scan` prints one JSON line per finding:

- `service`: a launchd job is not running. Recover with `launchctl kickstart -k gui/$(id -u)/<label>`.
- `auth_expired`: the worker's Claude login is gone. Ask the user to log in and stop here; reviving now only burns attempts again.
- `exhausted` with `cause: outage`: the last attempt made no API call (login expiry, host outage). Revive it.
- `exhausted` with `cause: own_failure`: read that session in `logs/review-poller/worker.log` and report the cause. Do not revive blindly.
- `dead_running`: the queue says running but the pid is gone. Revive it.
- `stale_waiting`: due for over an hour but not started. Check `logs/reviewctl-serve*.log` for pause or concurrency limits.

## Revive

`python3 -I skills/doctor/doctor.py revive` is a dry run listing outage-exhausted and dead jobs; add `--execute` to apply, or pass URLs (or `jira:KEY`) to pick jobs.

- The queue's source of truth is the `files` row `logs/queue.json`, not `records` (a mirror). The server keeps it in memory, so the script stops `reviewctl-serve`, edits it, and starts it again.
- Never edit the DB while the server runs: the next tick overwrites the change.

## Verify

Re-run `scan` and confirm the revived jobs are `waiting` or `running`. Report each job and its cause. If the same cause keeps recurring, fix it in `app/src/queue.ts` with a test.
