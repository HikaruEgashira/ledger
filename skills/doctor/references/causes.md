# Stall causes seen

## Outage-exhausted job kept peer_ok
- Symptom: queue job `exhausted`, `peer_ok: true`, never revived after the outage ended.
- Confirm: the job's last session result has `duration_api_ms":0` and `<synthetic>` replies; the `worker_health` doc (`bun app/src/lib/store.ts rows worker_health`) shows a failure window over the failed attempts.
- Cause: a peer succeeded between the first failure and the outage, and `peer_ok` stuck, so later outage failures counted as the PR's own.
- Recovery: `bun skills/doctor/doctor.ts revive --execute URL`.
- Fix: e1637eb resets `peer_ok` on every failure.

## Linked task members stuck in triage
- Symptom: a Slack task linked to a Jira primary stays `triage` for days.
- Cause: members left triage only through `record`/`dispatch` on the primary; a run that found nothing to record, or a primary waiting on a human, never settled them.
- Fix: `tasks.ts check` settles members after a settled run; a human-waiting primary is targeted when a member moves.

## Queued ledger row with no scope
- Symptom: `queued`, `intake.source` null, no active review request (dismissed-own-review intake, manual intake, expired request).
- Cause: `targets()` required a poller scope or an active request.
- Fix: unscoped queued rows run as `direct`.

## Error row never retried
- Symptom: `error` with a transient `last_error` (HTTP 500, `gh pr view timed out`); live data goes stale.
- Cause: `UNAVAILABLE_RE` in `reviewctl/core.ts` missed these, so sync never revisited them.
- Fix: the regex covers `HTTP 50x` and verification timeouts.

## Error row: evidence artifact ENOENT
- Symptom: `error` with `cannot read evidence artifact review-artifacts/records/<repo>--<n>.<hash>.json: ENOENT`, many PRs at once.
- Confirm: `review-artifacts/records/` is missing the frozen files the rows' `evidence_path` points to (gitignored, local only; the dir was recreated).
- Cause: `loadArtifact` threw on a deleted frozen record, so sync never reached `evaluate` and the row stayed `error`.
- Recovery: sync resumes them on its own once the fix is live (`EVIDENCE_MISSING_RE` in `syncRows` targets); a missing file is evaluated as absent evidence. The row can return to `queued` with the old path still recorded until invalidation or a new record.
- Fix: `loadArtifact` returns null on ENOENT (evaluate then says `review evidence is missing`); `known-errors.ts` id `evidence-artifact-missing`.

## Frozen evidence file deleted
- Symptom: `error` with `cannot read evidence artifact review-artifacts/records/<name>.json: ENOENT`, many rows at once.
- Confirm: `ls review-artifacts/records` lacks the files named in `evidence_path` (the dir is untracked, so a clean/wipe removes it).
- Recovery: sync targets these rows itself; before that fix error rows resumed only via `cli.ts sync URL`.
- Fix: `loadArtifact` treats ENOENT as no evidence; `known-errors.ts` has `evidence-artifact-missing`.

## Request-changes write rejected (HTTP 422)
- Symptom: `error` with `commit-bound request-changes write was rejected (HTTP 422): gh: Unprocessable Entity (HTTP 422)`.
- Confirm: `gh pr view URL --json reviews` already shows our CHANGES_REQUESTED review at `change_request.head_sha`, submitted a second before `attempted_at` (a duplicate write; the earlier one stands).
- Recovery: `bun --no-install app/src/reviewctl/cli.ts sync URL`; the row returns to `queued`.
- Fix: on a 4xx rejection `request-changes` re-reads the PR and settles as `changes_requested` when an identical-head request already stands; unresolved rejections still need triage.

## Request-changes write rejected: integration cannot access the resource (HTTP 403)
- Symptom: `error` with `commit-bound request-changes write was rejected (HTTP 403): gh: Resource not accessible by integration (HTTP 403)`.
- Cause: the GitHub integration identity used for the write lacks access to the target repository or permission to write pull request reviews; this is a permission rejection, not a transient service outage.
- Recovery: restore the integration's repository access and pull request review write permission, then run `bun --no-install app/src/reviewctl/cli.ts sync URL` for every affected row.
- Fix: Unresolved permission errors remain in triage. The access grant itself is configured outside this repository.

## Approval write rejected: integration cannot access the resource (HTTP 403)
- Symptom: `error` with `commit-bound approval write was rejected (HTTP 403): gh: Resource not accessible by integration (HTTP 403)`.
- Confirm: read the exact PR and review list with `gh pr view URL --json state,headRefOid,reviews,reviewDecision`; compare the live head to `approval.head_sha`. An empty review list at that head confirms the approval did not land. This is a repository-access or pull-request-review-write permission rejection, not a transient API outage.
- Recovery: restore the integration's access to the repository and permission to write pull request reviews, then run `bun --no-install app/src/reviewctl/cli.ts sync URL` for each affected row. Until access is restored, leave the row in `error`; retrying the approval cannot recover it.
- Fix: the access grant is configured outside this repository. Keep the error visible for triage rather than classifying a permission rejection as an outage.

## Evidence path escapes the workspace (foreign ROOT)
- Symptom: `error` with `evidence_path escapes the workspace` while `evidence_path` is a plain `review-artifacts/records/<name>.json`.
- Confirm: loading the row from the main checkout succeeds (`loadArtifact(row)`); the error was written on 2026-11-30 when reviewctl ran from a `/private/tmp/...t3-worktrees...` copy whose `ROOT` resolved the artifact outside itself (the same run also wrote the ENOENT rows above).
- Recovery: `bun --no-install app/src/reviewctl/cli.ts sync URL` (the stuck PR went to `closed`).
- Fix: sync retries these rows itself (`evidenceErrorRetryable`); `known-errors.ts` id `evidence-path-foreign-root`. An absolute or `..` path is not matched and still goes to triage.

## Primary GitHub API rate limit marks rows `error`

- Symptom: `last_error` "GraphQL: API rate limit already exceeded for user ID N." on a ledger row; triage job started for it.
- Confirm: `gh api rate_limit` shows graphql/core remaining 0 around `updated_at`.
- Recovery: none needed after the fix; sync retries the row once the limit resets (or `bun --no-install app/src/reviewctl/cli.ts sync URL`).
- Fix: `UNAVAILABLE_RE` only matched "secondary rate limit"; it now also matches the primary limit, so sync halts the run without poisoning the row. Known error `github-rate-limit`.

## GitHub GraphQL TCP read failed with `no route to host`

- Symptom: an error row has `Post "https://api.github.com/graphql": read tcp ...: read: no route to host`.
- Confirm: the failure is at the host TCP route to GitHub, before a GraphQL response or PR-specific verdict. Check the worker/session error and current network reachability; the destination IP and ephemeral source port vary.
- Cause: a transient host or network routing outage prevented the worker from reaching GitHub.
- Recovery: `bun --no-install app/src/reviewctl/cli.ts sync URL` after connectivity returns; sync refreshes the live PR state and clears the stale error.
- Fix: `UNAVAILABLE_RE` now classifies `no route to host` as a shared outage so rows are retried by sync, and `known-errors.ts` id `github-network-no-route` prevents a new triage for this signature.

## GitHub GraphQL HTTP/2 connection could not be established
- Symptom: an error row has `Post "https://api.github.com/graphql": http2: client conn could not be established`, sometimes preceded by aqua metadata timestamp warnings.
- Cause: a transient host or network failure prevented the GitHub CLI HTTP/2 client from establishing its connection. Aqua timestamp warnings are filesystem metadata noise and do not explain the API failure.
- Recovery: reconcile the PR's current state with read-only GitHub evidence, then run `bun --no-install app/src/reviewctl/cli.ts sync URL` after connectivity returns.
- Fix: classify this connection error with the other shared outages in `UNAVAILABLE_RE`, so full sync retries affected rows and known-error triage suppresses repeats.

## "Could not resolve to a Repository" on an existing repo
- Symptom: `error` with `GraphQL: Could not resolve to a Repository with the name '<org>/<repo>'. (repository)`.
- Confirm: `gh repo view <org>/<repo>` and `gh pr view URL` succeed; the repo is not deleted or renamed.
- Cause: transient token-scope/auth glitch on the GitHub side.
- Recovery: `bun --no-install app/src/reviewctl/cli.ts sync URL` (coderabbit#21 returned to a normal status).
- Fix: sync continues with the next row and retries the repository on each pass. A repeated failure also goes to triage; `known-errors.ts` id `repo-unresolved-transient`.

## Guarded review withdrawal started; write outcome is not yet confirmed
- Symptom: this exact marker appears as a ledger `error` while a guarded review withdrawal is in progress.
- Cause: withdrawal persists the marker before calling GitHub, and the queue can observe that intermediate state before the command records its confirmed result.
- Recovery: inspect the row's withdrawal receipt and live review state. If the dismissal is confirmed, the withdrawal command has recovered the row to `queued`; if the outcome is genuinely unknown or rejected, its more specific error remains available for triage.
- Fix: Full sync reads the review by ID and checks its URL, commit against the saved request. DISMISSED confirms the withdrawal. CHANGES_REQUESTED confirms it did not land and restores normal evaluation. Closed and merged PRs transition first. An inconclusive read keeps the write blocked and exposes the error to triage.
