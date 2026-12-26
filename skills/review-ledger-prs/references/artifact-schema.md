# Review evidence artifact

Store one JSON object per PR under `review-artifacts/`.

```json
{
  "schema_version": 1,
  "request_generation": 0,
  "url": "https://github.com/<org>/example/pull/123",
  "base_sha": "40-hex-character SHA",
  "head_sha": "40-hex-character SHA",
  "reviewed_at": "2026-07-24T04:00:00Z",
  "verdict": "approve",
  "coverage": {
    "diff": "pass",
    "security": "pass",
    "tests": "pass",
    "test_evidence": ["the redirect target is compared with the registered value before use"],
    "tests_not_applicable_reason": null
  },
  "review_threads": {
    "unresolved": 0,
    "verified_at": "2026-07-24T04:00:00Z",
    "method": "gh",
    "pr_updated_at": "2026-07-24T03:59:55Z"
  },
  "findings": [
    {
      "severity": "low",
      "status": "open",
      "summary": "Non-blocking observation",
      "location": "src/example.ts:10"
    }
  ],
  "escalation": {
    "required": false,
    "reason_code": null,
    "detail": null
  },
  "delivery": {
    "release": {
      "mode": "github-actions",
      "identifier": "Deploy production",
      "environment": "production",
      "reason": null
    },
    "monitoring": {
      "window_minutes": 30,
      "signals": [
        {
          "name": "error-rate",
          "source": "siem",
          "healthy_when": "5xx remains below the established baseline threshold",
          "failure_when": "5xx breaches the release threshold"
        }
      ]
    },
    "recovery": {
      "preferred_strategy": "rollback",
      "procedure": ["Run the repository-defined production rollback workflow"],
      "verification": ["Previous revision is serving and smoke checks pass"],
      "human_boundaries": ["irreversible-data-loss"]
    }
  },
  "notes": "Optional concise review notes"
}
```

Allowed verdicts are `approve`, `changes_requested`, and `escalation`; the
escalate runner never writes `escalation`.
Diff and security coverage may be `pass` or `incomplete`; `approve` requires
both to be `pass`. CI runs the tests and `gate` checks them, so set `tests` to
`pass` and put the fact you confirmed in the code in `test_evidence`; use
`not_applicable` with a concrete reason when there is no code to confirm. Findings use Critical, High,
Medium, or Low severity and `open` or `resolved` status.

For `escalation`, set `escalation.required` to `true` and use exactly
one reason code from the policy. For `approve`, it must be `false`, all blocking
findings must be resolved, and review-thread verification must be current.
Capture the PR's `updatedAt` immediately before checking threads, store it as
`pr_updated_at`, then verify threads. The final live refresh must still have the
same value. When review threads are the unavailable evidence, use
`unresolved: null`, `verified_at: null`, `pr_updated_at: null`, and
`method: "unavailable"`; this is valid only with `escalation`.

The delivery plan is mandatory before approval. `mode: "not_applicable"`
requires a concrete release reason, no signals, and
`preferred_strategy: "not_applicable"` with empty procedure/verification lists.
Otherwise, identify the real release path, a monitoring window of at least 30
minutes (it applies to SIEM monitoring only), the health/failure signals, and a
reversible recovery procedure. Each signal's `source` is `siem` for a log signal,
or `direct` for a read-only check of the changed function on the released target
(production URL, screen, or read command). When the target has no SIEM logs, plan
`direct` signals only.

For `github-actions`, `delivery.release.identifier` is the exact workflow name
reported by `gh run view --json workflowName`: the `name:` of the workflow file,
or its path (`.github/workflows/deploy.yml`) when it has no `name:`. The match is
case-sensitive, so `terraform` does not name a workflow called `Terraform`.
`reviewctl approve` checks this, with and without `--execute`, against the
`.github/workflows/*.yml` and `*.yaml` files of the tree that merging the PR produces, or
of the PR head when GitHub has no such tree. If that list is complete and has no
match, approval fails with the available names. An incomplete lookup warns
with the cause and known names. It cannot establish absence, and a permanently
unreadable unrelated file would otherwise block approval indefinitely.
Check the workflow source when available. After merge, delivery still verifies
the run name and routes a missing workflow to investigation and correction.

Monitoring signal names must be unique. `human_boundaries` accepts only these fixed reason codes:

- `irreversible-data-loss`
- `legal-privacy-customer-notification`
- `human-only-production-authentication`
- `unresolved-business-tradeoff`

Use an empty list when none applies. A `not_applicable` delivery has no
monitoring signals, recovery steps, verification steps, or human boundaries.

Run `reviewctl record` after writing the artifact. It records the artifact's
SHA-256 digest in the ledger; later modification invalidates the approval gate.
The delivery plan is frozen at the commit-bound approval write. The
post-approval artifact may refresh timestamps and thread evidence, but cannot
change that plan. Once approval confirmation succeeds, its full evidence
artifact is immutable for those base and head SHAs.
