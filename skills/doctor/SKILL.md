---
name: doctor
description: Find review-factory work that owes a move but is not moving, whatever the cause, then diagnose and recover it. Use when a PR or task "leaked", the queue looks stalled, after a login/network outage, or as a periodic health check.
---

# Doctor

Stalls have many causes and new ones keep appearing. Do not search for known causes: start from what should be moving, find what is not, then investigate each one.

Run from the repository root with `dangerouslyDisableSandbox` (launchctl and other processes are hidden in the sandbox). A serve installed by `scripts/install-launchd.sh` keeps its store outside the checkout. The commands follow the `.ledger-state-dir` it recorded in the checkout it was run from; from any other checkout, set `LEDGER_STATE_DIR` to the value in its plist, or they read another store (`docs/state-directory.md`).

## 1. Find stalled work

`bun skills/doctor/doctor.ts scan [--grace-hours N]` lists the company's own work (PRs in the configured org and work-tool tasks; other GitHub orgs are skipped) whose next move is ours and has had no progress for N hours (default 1):

- `github`: an open PR directly requesting the user's review (from GitHub, not the ledger).
- `ledger`: rows in `queued`, `error`, `recovering`, `approval_pending_verification` and outstanding delivery investigations.
- `authored`: the user's PRs in `mine_changes_requested` / `mine_ready_to_merge`.
- `task`: tasks with ball `triage`.

A waiting job without a retry time ages from its enqueue time or last finish. Active holds and occupied worker slots defer the diagnosis. Running jobs, recent retries and jobs finished since the item last changed count as moving. For a shared delivery job, `stalled` lists all members once. Reviving any member resets the shared job unless it is still running. Also printed: `service` (serve not running under launchd), `job_stalled` (a scheduled sync that has not started for three cadences past its last start) and `worker_failing` (the runner failed several times in a row).

A `task_source_missing` fact is an open task whose source has no connector, so no task sync updates it. With `closes_with_issue: true` the `issue-sync` job still closes it once its GitHub Issue closes. Otherwise add a connector (`skills/sources/<name>/SOURCE.md` or the `extensions/` equivalent), or close the task with `tasks.ts record ID --ball done --note <evidence>` after reading its URL.

A `production_action` fact groups the PRs awaiting the same production operation. The ledger shows the approved procedure and evidence. A successful successor or verified recovery clears the request. This needs no queue revival or operator-only GitHub Issue.

A `delivery_read_access` fact identifies a missing observation reader. Keep the row unresolved and visible. Reviving the queue cannot supply the evidence.

Intentional holds are skipped using the app's own predicates (`app/src/doctor-holds.ts`: draft, scope exclusion, approved at head, parked, dispatched to a human, merge loop). When you find a new intentional hold, add its predicate there rather than to the scan; a hold that leaves no trace the app can check is a bug.

## 2. Diagnose each stalled item

Follow the item through the pipeline and stop at the first stage that did not do its job:

1. Intake: is it in the ledger / authored / tasks store? If not, check the source scopes and the sync logs (`logs/review-*-sync*.log`, `logs/review-poller/poller*.log`).
2. Targeting: is it in the queue? If not, read `targets()` in `app/src/queue.ts` (and the authored/task equivalents) to see which condition drops it.
3. Execution: if the job failed, read its session in `logs/review-poller/worker.log` by `session_id`. A last result with `duration_api_ms":0` means the worker never reached the API (login, network).
4. Verdict: if the job finished, read why the ledger did not advance (`decision.reasons`, `last_error`).

Ledger `error` rows do not wait for a scan: the queue starts one top-priority `triage:<hash>` job per error signature (URLs, SHAs, numbers and quoted values masked, see `app/src/error-triage.ts`), listing every row with that error. Full sync handles errors matched by `app/src/known-errors.ts`. Verify recovery for each row. A diagnosis alone leaves the group eligible for retry with the queue’s usual backoff and attempt budget. For an unknown withdrawal, sync reads the exact GitHub review. An exact CHANGES_REQUESTED means the write did not land. An inconclusive read keeps writes blocked while sync retries.

Check `references/causes.md` for causes seen before. When the cause is new, append it there: symptom, how to confirm, recovery, and the code fix if one landed.

## 3. Recover

- Queue job stuck (exhausted, dead pid): `bun skills/doctor/doctor.ts revive --execute URL ...`. The queue's source of truth is the `queue` table (one row per URL) and the server keeps it in memory, so the script stops `reviewctl-serve`, edits it, and starts it again. Never edit the DB while the server runs.
- Service down: `launchctl kickstart -k gui/$(id -u)/<label>`.
- `worker_failing`: fix the runner (worker_command) first, see `reason`; reviving before that only burns attempts.
- Upstream gap (intake, targeting, verdict): fix the cause rather than forcing the item in.

For recurring failures, include a regression test with the fix and merge the branch into `main` through a pull request.

## 4. Verify

Re-run `scan`, confirm each recovered item is now running or done, and report each item with its cause and what was done.
