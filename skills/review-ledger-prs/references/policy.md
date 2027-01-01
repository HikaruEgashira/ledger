# Approval and dispatch policy

## Approval gate

Approve only when all conditions are true immediately before the write:

1. The exact PR URL is present in the `pull_requests` table.
2. The PR is open, non-draft, and not conflicting.
3. Live base and head SHAs equal the SHAs in the completed evidence artifact.
4. The exact diff, affected callers, and security impact were reviewed.
5. The evidence names a concrete fact confirmed in the code that supports the
   approval.
6. Required CI has no pending or failed result. An `UNSTABLE` merge state passes
   when only approval-gated or advisory checks explain it.
7. Unresolved review threads are verified as zero using the gh cli, after each
   one was judged as in the skill's "Unresolved threads".
8. No active `CHANGES_REQUESTED` review remains. The agent's own confirmed
   change request bound to an older head is satisfied, not active, when the
   completed evidence approves the exact current head. One on the same head is
   satisfied by evidence reviewed after it, when it is the sole blocker.
   Unverified or others' change requests remain active.
9. No unresolved Critical, High, or Medium finding remains.
10. A concrete release, monitoring, and reversible recovery plan is recorded,
    or the change is explicitly proven non-releasing.

Any unknown is a closed gate, not evidence of safety.

## Correcting an erroneous agent review

Withdraw an agent-authored `CHANGES_REQUESTED` review when the code at its
current head disproves every blocker it claims: the traced path, or a run of
exactly that path, shows that the claimed behavior does not occur. This needs no user
instruction. A reply you did not check against the code is not disproof. Never
withdraw another person's review. Use the guarded ledger command; never use a
raw dismissal. It must bind the exact
ledger URL, current base and head SHAs, and the REST ID of the row's current
confirmed change request. A GitHub `DISMISSED` response and a live pull-request
review read must both confirm that exact review.

A confirmed withdrawal invalidates the obsolete evidence and returns the
current refs to review. It is not an approval and does not waive failed or
pending CI, unresolved threads, active reviews from others, stale refs, or any
other approval gate.

## Agent-owned outcomes

The agent must handle these without human dispatch:

- code defects, vulnerabilities, or maintainability findings;
- failing, flaky, missing, or still-running CI that can be inspected;
- unresolved review comments or a changed head SHA;
- large or cross-cutting diffs;
- unfamiliar code, low confidence, or need for additional investigation;
- fixable merge conflicts or an out-of-date branch;
- a need to request concrete changes from the author.

The outcome is `changes_requested`, `wait_ci`, or continued `review`. When a
call needs more judgement than the current runner has, record an `escalation`
verdict with one reason code (`required-human-identity`,
`business-risk-acceptance`, `unavailable-evidence`, `ambiguous-intent`,
`incident-coordination`). It moves the PR to the escalate runner, which must end
in `changes_requested` (naming what the author must supply) or `approve`; a
review never reaches a human.

## Evidence freshness

`reviewctl gate` and `approve` refuse evidence that is too old to stand for the
live PR. The limits live in `evaluate` (`app/src/reviewctl/core.ts`):

- `reviewed_at` and `review_threads.verified_at` may each be at most 5 minutes
  old (`maxAgeMinutes`) when the gate runs, and at most 1 minute in the future
  (clock skew).
- The thread check must also match the live `updatedAt` through
  `review_threads.pr_updated_at`: any PR activity after it refuses the gate,
  whatever its age.
- The age limits do not apply while CI is failed or pending, once the approval
  is confirmed, or (for `reviewed_at`) to a `changes_requested` verdict: then
  refs, CI and review state, not age, decide.

A refusal for age means: re-read threads and `updatedAt`, rewrite the evidence,
`record`, and run `gate` again in the same run.

## Delivery completion

Approval and merge are intermediate states. Completion requires:

- verified release of the reviewed merge SHA to the intended environment;
- a healthy observation of the release, from either:
  - a direct read-only check of the changed function on the released target,
    with no waiting time; or
  - a continuous SIEM-log analysis interval of at least 30 minutes and at least
    the frozen plan's monitoring window, whichever is longer, with every planned
    signal supported by SIEM evidence and no relevant problem in it;
- if an incident occurred, successful reversible recovery, a healthy
  post-recovery observation from either source, and a postmortem;
- tamper-evident receipts recorded in the ledger.

A direct check exercises what the PR changed, through the production URL, the
screen, or a read command. A green deploy job, a generic health endpoint, or
infrastructure state says nothing about the change and is not one. Direct checks
only read: never generate load or change data. For monitoring by logs, SIEM is
the source.

The owner or an interactive agent performs routine rollback, redeployment,
feature-flag containment and hotfix delivery. The background delivery worker
observes the release, verifies recovery and hands production actions to them
through a [local dispatch](delivery-lifecycle.md#recovery) shown on the board and in doctor.
Only file an Issue for a code change an automated coding agent can implement with a specific target
and acceptance criteria. Keep operator-only requests in the ledger.
The background worker never changes production or reruns workflows. Human dispatch during
recovery is limited to irreversible data-loss acceptance, legal/privacy or
customer notification, human-only production authentication, and unresolved
business tradeoffs.

When verified recovery evidence makes a forward-fix PR safer than a revert,
implement and publish the smallest root-cause remediation without separate user
confirmation. Never push to, amend, or force-push the reviewed PR's head
branch. Use a new branch and separate PR from a normal implementation checkout
outside this agent's checkout, with a signed commit and the repository's normal
authenticated non-force push path. Stop on signing or authentication failure;
do not bypass either requirement. Do not request a review from anyone. Track it
as an authored PR; never add it to the review ledger manually. Do not mark
recovery successful until that PR's fix is merged, released, and verified.

Human decisions after merge use these reason codes.

- `irreversible-data-loss`
- `legal-privacy-customer-notification`
- `human-only-production-authentication`
- `unresolved-business-tradeoff`

The reason must already be declared in the frozen delivery plan. Except for
human-only production authentication, record the adverse event, impact, and
containment before requesting a human decision. Send that request once in a
PR comment. The local `production-action` record never posts a comment.
