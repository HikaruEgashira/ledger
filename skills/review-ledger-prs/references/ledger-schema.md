# Ledger intake schema

The `pull_requests` table in `review-factory.db` holds one row per in-scope PR. Trusted intake creates a row with `newRow` in this minimal form before `applyLive` evaluates it (often moving it to `queued`):

```json
{
  "schema_version": 1,
  "repository": "example-org/example",
  "pr_number": 123,
  "url": "https://github.com/<org>/example/pull/123",
  "status": "candidate",
  "priority": 50,
  "added_at": "2026-07-24T04:00:00Z"
}
```

The URL, repository, and PR number must agree; only `<org>` URLs are accepted.
Priority ranges from 0 through 100, with lower values processed first. URLs
must be unique.

The review CLI owns all other fields, including `live`, `last_synced_at`,
`evidence_path`, `evidence_sha256`, `decision`, `approval`, and `last_error`.
Intake must not pre-populate review evidence or approval state. Review agents
use the intake CLI and do not directly edit, delete, or retarget rows.

The trusted direct-request sync adds only open <org> PRs whose live
`reviewRequests` contains the authenticated login as a `User`. It records:

```json
{
  "intake": {
    "mode": "direct-personal-review-request",
    "reason": "GitHub directly requested review from example",
    "observed_at": "2026-07-24T04:00:00Z",
    "base_sha": "40-hex SHA",
    "head_sha": "40-hex SHA",
    "pr_updated_at": "2026-07-24T03:59:55Z"
  },
  "review_request": {
    "active": true,
    "reviewer": "example",
    "observed_at": "2026-07-24T04:00:00Z",
    "base_sha": "40-hex SHA",
    "head_sha": "40-hex SHA",
    "pr_updated_at": "2026-07-24T03:59:55Z"
  }
}
```

The search must complete within its limit. Each new row requires a live check of the open PR and its URL. A failed check defers that candidate (`REQUEST_DEFERRED`) to the next sync. Other validated rows are saved even though the command reports a nonzero exit. Team-only
and CODEOWNERS-only requests are excluded. When a direct request is removed,
sync sets `review_request.active` to `false` but retains the action-scope row.

The same sync also adds open <org> PRs whose `latestReviews` shows the
authenticated login's latest review as `DISMISSED` (stale after a push), so
reviews posted outside the ledger still get re-reviewed. These rows use
`intake.mode: "dismissed-own-review"` and carry no `review_request`.

Review-poller intake records `intake.mode: "trusted-exact-url"` with the
required `intake.source: "review-poller"` and `intake.scope`.

For an explicit review request from the user, `intakectl add <URL> --source user --reason "<reason>" --execute`
records the same mode with `intake.source: "user"`, a nonempty reason, and no poller scope.
Only the supplied open, non-draft PR in the configured org is eligible. No search is performed.
An active, required `user` entry in `review_requests` marks it as direct. For a dismissed row, a request newer than the judgment and previous user request returns that row to `candidate` after live validation. The user entry carries `reason` and `at`. The original intake, judgment, priority and evidence stay on the row. For candidate and pre-merge rows except approved, refresh the user request without changing the original scope. Reopen changes_requested and escalation as queued. Keep approval verification and error recovery in charge. Ignore approved, closed and post-merge rows, poller duplicates and older or repeated requests. Without a timestamp, an active request with the same reason is a duplicate unless dismissed. See [all states](../../../docs/review-state-machine.md).

Poller intake sets `intake.source` (e.g. `review-poller`) and
`intake.scope` (a `[[scopes]]` name in `config/config.toml`); consumers must key on
these, not on `reason` text.

Existing `manual-explicit-url` records remain valid history. Intake
does not delete, reprioritize, or retarget existing rows.

The `approval` record binds the GitHub review to an exact commit and freezes
the delivery plan and its SHA-256 digest. `approved` is reached only after the
same base/head are refreshed and review threads are verified after the approval
timestamp.

The `withdrawal` record binds a correction backed by execution evidence to the exact current
base SHA, head SHA, and REST review ID stored in the row's confirmed
`change_request`. It is confirmed only after GitHub returns `DISMISSED` and the
same dismissed review is observed through the pull-request review list. The
original `change_request` remains as audit history with `verification:
"withdrawn"`; its evidence pointers are cleared so the current refs must be
reviewed again.

After merge, the CLI advances the row through
`merged_waiting_release`, `release_in_progress`, `post_release_monitoring`,
`recovering`, `recovered_monitoring`, and finally `completed`. A missing workflow awaiting correction is recorded in `delivery.missing_workflow`.
Missing plans, expired deadlines and uncorrectable missing workflows become
`delivery_abandoned` with `delivery.abandoned.{reason,at}` and `last_error`. The `delivery`
field contains the merge identity and SHA-256-bound lifecycle receipt ledger.
