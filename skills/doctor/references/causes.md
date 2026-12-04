# Stall causes seen

## Outage-exhausted job kept peer_ok
- Symptom: queue job `exhausted`, `peer_ok: true`, never revived after the outage ended.
- Confirm: the job's last session result has `duration_api_ms":0` and `<synthetic>` replies; `logs/worker-health.json` shows a failure window over the failed attempts.
- Cause: a peer succeeded between the first failure and the outage, and `peer_ok` stuck, so later outage failures counted as the PR's own.
- Recovery: `doctor.py revive --execute URL`.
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
- Recovery: sync requeues them once the fix is live; rows end `queued` with `evidence_path` null.
- Fix: `loadArtifact` returns null on ENOENT (evaluate then says `review evidence is missing`); `known-errors.ts` id `evidence-artifact-missing`.

## Frozen evidence file deleted
- Symptom: `error` with `cannot read evidence artifact review-artifacts/records/<name>.json: ENOENT`, many rows at once.
- Confirm: `ls review-artifacts/records` lacks the files named in `evidence_path` (the dir is untracked, so a clean/wipe removes it).
- Recovery: `bun --no-install app/src/reviewctl/cli.ts sync URL` per row; the row returns to review.
- Fix: `loadArtifact` treats ENOENT as no evidence; `known-errors.ts` has `evidence-artifact-missing`.
