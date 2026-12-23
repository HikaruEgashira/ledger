# Delivery lifecycle

Merge is a transition, never completion.

```text
approved
  -> merged_waiting_release
  -> release_in_progress
  -> post_release_monitoring
  -> completed
                         \
                          -> recovering
                          -> recovered_monitoring
                          -> completed
```

## Deadlines and blockers

A failure recorded before rollout stays in the backlog when a later success starts a new observation window. Its shared successor remains one investigation under the historical start limit.

The seven-day release wait and three days after the monitoring window are investigation thresholds. Reconciliation continues for approved plans, including historical abandonments. A cancellation or skip without a successor after ten minutes calls for investigation. The queue reads outstanding work from `delivery.investigation` after reconciliation. An automatic investigator can verify read-only, record evidence, or propose a corrective PR. Never execute a rollback, production change, merge or workflow rerun in that role.

## Required receipts

Write receipts under `delivery-artifacts/` and record each with
`deliveryctl.ts record <PR_URL> <PATH>`.

### Incorrect release path

The approved delivery plan remains immutable. If post-merge evidence proves
that the effective release path is incorrect, append a correction in a new
artifact file. Use the digest of the immediately preceding plan, starting
with the approved plan:

```json
{
  "schema_version": 1,
  "url": "https://github.com/<org>/example/pull/123",
  "type": "delivery_plan_correction",
  "observed_at": "2026-07-24T04:30:00Z",
  "merge_sha": "40-hex SHA",
  "approval_base_sha": "40-hex SHA",
  "approval_head_sha": "40-hex SHA",
  "previous_delivery_plan_sha256": "64-hex SHA-256",
  "reason_code": "incorrect-release-path",
  "delivery_plan": {},
  "evidence": ["Concrete evidence for the actual release path"]
}
```

The replacement `delivery_plan` uses the same schema as review evidence. Run:

```bash
bun app/src/deliveryctl.ts replan \
  <PR_URL> delivery-artifacts/<owner>--<repo>--<number>-plan-correction-<N>.json
```

The command binds the correction to the exact ledger URL, approval refs, merge
SHA, previous plan digest, and correction artifact digest. Each correction
records the number of receipts already present. Verification replays the
chain and checks each receipt against the plan in effect when it was recorded.
Keep every correction and receipt file intact. A replacement release path
needs its own successful release and observation. Earlier failures and
incidents still require evidence.
The approved environment, monitoring requirements, recovery strategy, and
human-only boundaries remain fixed. Never use this path to weaken delivery
gates.

### Release

```json
{
  "schema_version": 1,
  "url": "https://github.com/<org>/example/pull/123",
  "type": "release",
  "observed_at": "2026-07-24T05:00:00Z",
  "merge_sha": "40-hex SHA",
  "status": "succeeded",
  "release_id": "12345",
  "release_attempt": 1,
  "release_identifier": "Deploy production",
  "release_url": "https://github.com/<org>/example/actions/runs/12345",
  "commit_sha": "40-hex SHA",
  "environment": "production",
  "evidence": ["Deploy job succeeded", "production revision is abcdef"]
}
```

Use `started`, `succeeded`, or `failed`. GitHub Actions records one start and
one outcome per run ID and attempt. Equal timestamps sort by numeric run ID,
then attempt, then start before outcome. Other receipts require unique timestamps.
A successful release needs a preceding matching `started` receipt with
the same release ID, attempt, identifier, environment, and commit. For
GitHub Actions, `release_id` is the numeric run ID, `release_attempt` is the
attempt number, and `release_identifier` exactly matches the frozen workflow
name. The recorder reads the real workflow run and verifies its status, URL,
workflow, attempt, and head SHA.

Never infer release success from merge or build success. Verify the deployed
revision and environment. Before recording success, refresh the local
repository so it contains both commits; the recorder runs
`git merge-base --is-ancestor <merge_sha> <commit_sha>` against that repository.
External releases use the same plan-bound identifier, environment, commit, URL,
and evidence fields, but omit `release_attempt`.

#### Failure before the deploy job started

A `failed` GitHub Actions receipt may carry `"deploy_not_started": true`. It
means that no job deploying to the plan's environment started in that
`release_id` and `release_attempt`. It says nothing about other attempts.
Reconciliation checks once before writing the field. For a supplied receipt,
`record` independently checks the claim and rejects it if unproven.

- The workflow file is read at the run's head SHA. The deploy jobs are those
  whose `environment` equals the plan's environment. Jobs that call a reusable
  workflow or compute `environment` from an expression could also deploy, so
  they must meet the same condition.
- Every such job is in the complete job list of that attempt with the
  conclusion `skipped`. A failed or cancelled job may have run, so it proves
  nothing.

If the workflow or job results cannot be read, no job declares the environment,
or the run comes from a pull request event, the field is omitted. A receipt
without the field, including every older one, means that not reaching production
is unproven, not that production was reached. The only valid value is `true`.
A job that changes production without declaring the environment is not detected,
so declare `environment` on every deploy job. The [completion gate](#completion-gate)
uses this field to decide whether the failure needs incident and recovery evidence.

### Observation

When only observation is missing and the plan needs a source outside direct checks and GitHub Actions, the queue holds the investigation until evidence arrives or a matching read-only method is available in `delivery_observation_readers` in config/config.toml. Doctor reports the missing source. This setting documents an existing reader and grants no privileges. The automatic investigator has no AWS access. A pending incident, recovery, postmortem or unknown release still needs investigation.

```json
{
  "schema_version": 1,
  "url": "https://github.com/<org>/example/pull/123",
  "type": "observation",
  "observed_at": "2026-07-24T08:00:00Z",
  "merge_sha": "40-hex SHA",
  "phase": "post_release",
  "status": "healthy",
  "started_at": "2026-07-24T05:00:00Z",
  "ended_at": "2026-07-24T05:30:00Z",
  "log_source": "siem",
  "issues": [],
  "signals": [
    {
      "name": "error-rate",
      "source": "siem",
      "healthy": true,
      "evidence": "SIEM query and aggregate showing no release-correlated 5xx increase"
    }
  ]
}
```

Use phase `post_release` or `post_recovery`, and status `healthy` or
`degraded`. `log_source` is `siem` (above) or `direct` (below).

For `siem`, every signal `source` must be exactly `siem`.
Analyze one continuous SIEM interval of at least 30 minutes and at least the
plan's full observation window, whichever is longer. A healthy receipt requires
every planned signal to be healthy. The exact planned signal set is required.

For `direct`, replace `signals` with `checks`, each of which exercised the
changed function on the released target:

```json
{
  "log_source": "direct",
  "issues": [],
  "checks": [
    {
      "name": "invoice export",
      "method": "http-get",
      "target": "https://app.example.com/invoices/export?month=2026-07",
      "expected": "200 and the tax column the PR adds",
      "actual": "200, header row contains tax",
      "healthy": true
    }
  ]
}
```

`method` is `http-get`, `http-head`, `screen`, or `read-command`. Checks only
read: never generate load or change data. There is no minimum interval;
`started_at` and `ended_at` are when the checks ran, after release (or recovery)
success. A plan signal whose `source` is `direct` must appear among the checks by
name. SIEM signals in the plan do not block a direct observation.

For both, any relevant problem makes the receipt degraded and must be recorded
in `issues`, a healthy receipt has empty `issues`, and timestamps must be
ordered, after merge, and not in the future.

### Incident

```json
{
  "schema_version": 1,
  "url": "https://github.com/<org>/example/pull/123",
  "type": "incident",
  "observed_at": "2026-07-24T05:10:00Z",
  "merge_sha": "40-hex SHA",
  "severity": "SEV2",
  "impact": "Checkout errors increased for production users",
  "signals": ["5xx threshold breached"],
  "containment_actions": ["Stopped rollout"],
  "suspected_release": true
}
```

### Recovery

When recovery requires a production change or workflow rerun, the background
worker verifies the current state and checks for a successful successor.
This includes unresolved incidents, cancelled or skipped runs without a successor,
manual external releases and releases still missing success after seven days.
When the investigation confirms an operation is needed, run `bun app/src/deliveryctl.ts dispatch <PR_URL> --reason-code production-action --execute`
for each affected PR. Omit `--execute` to preview. This local dispatch saves
the approved procedure, verification and current evidence in the ledger.
The board and doctor group PRs sharing a release attempt. A successful
successor or recovery clears the request. No GitHub notification is sent.
Use a corrective PR for code fixes. Only open an Issue for a code change
that an automated coding agent can implement with a named target and clear acceptance criteria.
The owner or an interactive agent performs the production action. The handoff
does not satisfy a recovery receipt or a human-only decision.

```json
{
  "schema_version": 1,
  "url": "https://github.com/<org>/example/pull/123",
  "type": "recovery",
  "observed_at": "2026-07-24T05:30:00Z",
  "merge_sha": "40-hex SHA",
  "strategy": "rollback",
  "status": "succeeded",
  "started_at": "2026-07-24T05:12:00Z",
  "completed_at": "2026-07-24T05:25:00Z",
  "actions": ["Rolled production back to the last known-good revision"],
  "verification": ["Previous revision is serving", "smoke checks pass"],
  "evidence": ["rollback run URL"]
}
```

Strategies are `rollback`, `feature-flag`, `hotfix`, `compatibility`, or
`redeploy`. A strategy differing from the review plan requires
`deviation_reason`.

### Forward-fix PR recovery

Prefer a forward fix over a revert when current evidence identifies a
correctable defect and reverting would discard valid changes or would not
address the root cause. Implementing and publishing the smallest root-cause
remediation needs no separate user confirmation. This standing authority does
not cover unrelated cleanup or any human-only recovery boundary.

1. Never push to, amend, or force-push the reviewed PR's head branch. Use a
   normal implementation checkout outside this agent's checkout, create a new
   branch, read the repository instructions, make the smallest root-cause fix,
   add a regression check, and run proportionate verification.
2. Create a signed commit and publish a separate remediation PR through the
   repository's normal authenticated non-force push path. Link the original PR
   and incident evidence. Do not request a review from anyone. Stop
   on signing or authentication failure; never use an unsigned or alternate
   authentication fallback.
3. Keep the original delivery row in `recovering`. An open, approved, or merged
   remediation PR is not itself a successful recovery.
4. After the fix is released, record a `recovery` receipt with strategy
   `hotfix` or `compatibility`, include the remediation PR and release evidence,
   and set `deviation_reason` when it differs from the frozen plan.
5. Complete the post-recovery observation and postmortem before
   running the completion gate.

The remediation PR is outside the original ledger URL's action scope. It is the
agent's own PR, tracked by the authored-PR flow; never add it to the review
ledger manually.

### Postmortem

```json
{
  "schema_version": 1,
  "url": "https://github.com/<org>/example/pull/123",
  "type": "postmortem",
  "observed_at": "2026-07-25T03:00:00Z",
  "merge_sha": "40-hex SHA",
  "path_or_url": "docs/postmortems/0123-release-recovery.md",
  "root_cause": "Concrete root cause",
  "actions": ["Preventive action with owner or tracking link"]
}
```

## Completion gate

`deliveryctl.ts complete <PR_URL>` succeeds only when:

- the merge commit is known;
- the latest release event is a plan-bound success, has a matching start event,
  and its real commit contains the reviewed merge commit;
- the latest relevant observation is a healthy post-release one: a direct check
  of the changed function, or a full SIEM window of at least 30 minutes; or
- after an adverse event (a failed release, degraded observation, or incident), the latest
  recovery after the latest adverse event succeeded, the latest relevant
  observation is a healthy post-recovery one from either source, and a postmortem exists after the latest incident and recovery.

A failed release is not an adverse event when all of these hold:

- its receipt carries the verified `"deploy_not_started": true`;
- a later plan-bound release that contains the merge commit is recorded as `succeeded`;
- the delivery has no incident and no recovery receipt.

The later success is then the latest release, and only the healthy
`post_release` observation after it is required. If any condition is missing,
the failure needs the full recovery path above.

The gate evaluates the latest coherent chronological sequence. An old success
cannot mask a later failed/started release, degraded observation, incident, or
failed/started recovery.

For a genuinely non-releasing change, the reviewed plan must explicitly mark
release and recovery `not_applicable`; merge can then complete the lifecycle.

## Human-only recovery boundaries

The owner or an interactive agent performs documented reversible actions.
Use a GitHub comment dispatch only when recovery
requires irreversible data loss acceptance, legal/privacy/customer
notification, human-only production authentication, or an unresolved business
tradeoff. Continue containment and evidence collection while that decision is
pending.

Use only the fixed reason codes declared in the frozen plan:

- `irreversible-data-loss`
- `legal-privacy-customer-notification`
- `human-only-production-authentication`
- `unresolved-business-tradeoff`

Except for a production-authentication boundary, first record the incident,
impact, and containment. Then use the guarded, idempotent dispatch:

```bash
bun app/src/deliveryctl.ts dispatch \
  <PR_URL> --reviewer <LOGIN> --reason-code <CODE> \
  --detail "<single human decision needed>" --execute
```

If a dispatch write has an unknown outcome, verify externally that no matching
comment exists, then reconcile the exact dispatch before retrying:

```bash
bun app/src/deliveryctl.ts reconcile-dispatch \
  <PR_URL> --dispatch-sha256 <SHA256> \
  --evidence "<how the missing comment was verified>" --execute
```

Definitive HTTP 4xx and GraphQL mutation rejections are recorded as rejected,
not unknown, and can be retried after correcting the authentication path.
