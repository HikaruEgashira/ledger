---
name: review-ledger-prs
description: Strictly review, approve, request changes on, withdraw an erroneous current change request, minimally dispatch, and operate the full merge-to-release lifecycle for <org> pull requests listed in the agent's ledger (the `pull_requests` table). Use whenever an agent processes the review queue, corrects its current review, re-reviews a changed PR, monitors CI or review transitions, follows a merge into release, performs post-release health monitoring, recovers a regression, closes the delivery with verified receipts, or runs one monitoring pass on a recurring automation tick.
---


`<write_app>` is `ghtkn_write_app` in `config/config.toml`; when unset it is `<org>/write`. Use exactly that value for every GitHub write.

# Review ledger PRs

During PR review, do not create GitHub Issues, even for follow-ups requested by repository guidance. Record out-of-scope findings in the review evidence. This also applies to dependency bot PRs. (User request, 2027-01-02: 「PR対応・レビューでissue起票しないようにできない？」)

Keep access failures (re-authentication, a permission or SSO refusal, a sandbox denial) off the PR and out of author messages. Report the access error in the worker result so the queue can retry. Do not dispatch a review to a human.

Keep the `pull_requests` table as the sole action-scope boundary. It is a SQLite table, not a file: find a row with
`bun app/src/reviewctl/cli.ts list | rg <url>`, never by grepping files. The queue already applied scope config; a
requested review is in scope even when a scope's `exclude_repo_patterns` matches its repo, so never skip it for that.
CI blockers are only the checks `reviewctl gate` reports; never ask an author to fix a check it leaves out (config
`approval_gated_checks` pass only after an approval), even if `statusCheckRollup` shows it failing. When such a check
fails, my approval is what it waits for: read its report, judge the exception it asks to accept as part of the diff, and
request a change only for what the report says an approval does not clear. Read
[references/policy.md](references/policy.md) before making a decision and
[references/artifact-schema.md](references/artifact-schema.md) before writing
evidence. Read [references/ledger-schema.md](references/ledger-schema.md) only
when validating the trusted intake format. When the user explicitly asks for review of an exact PR URL,
run `bun app/src/intakectl.ts add <URL> --source user --reason "<why the user requested review>" --execute`
for that URL only. When the message timestamp is available, pass `--requested-at <ISO-8601>` and reuse it on retries. Otherwise the intake time is used. Do not infer URLs from mentions, search for other candidates, or edit scope.
This records the request and leaves judgment and approval to the usual gates. Read
[references/delivery-lifecycle.md](references/delivery-lifecycle.md) before
acting on a merged PR. Merge is not a completion state.

Reviewing is review-only. Never push commits, branches, tags, or other
code/ref changes to a remote repository, including for a listed pull request.
Do not run `git push` or an equivalent remote-code mutation. Guarded,
ledger-scoped review metadata writes remain allowed. The one exception is a PR
the queue prompt says a dependency bot opened: fix it on its own head branch as
"Dependency bot PRs" describes.

When verified recovery evidence requires a code or configuration change, never
push to, amend, or force-push the reviewed PR's head branch. Without separate
user confirmation, use a normal implementation checkout outside this
agent's checkout to create a new branch and a separate forward-fix PR containing the
smallest root-cause remediation. Use a signed commit and the repository's
normal authenticated non-force push path; stop rather than bypass signing or
authentication failure. The remediation PR is the agent's own
PR: it is tracked by the authored-PR flow and never added to the review ledger.

## Progress todos

At the start, create your plan with TaskCreate (one task per step) and keep each task's status current with TaskUpdate; the ledger sidebar shows this list. When the runner has no TaskCreate, go straight to the work.
The first task's description starts with `目標:` and states the queue to process and the disposition each PR needs. Create no task before it.

## Parallel execution

Use subagents for actionable ledger work. The coordinator validates and
synchronizes the ledger, then assigns each independent changed, newly eligible,
or newly due PR URL to one subagent. Fill available slots while actionable rows
remain; an unchanged row with the same recorded blocker is not work to repeat.
Open every subagent brief with the goal, then pass file pointers (ledger URL, artifact paths) rather than inlined context. You own every subagent's result: read its artifact and verify the live state yourself before you report. A retry or re-review goes to a fresh subagent with the original brief and the prior report.

Name each subagent `<owner>_<repo>_pr_<number>_<phase>`, normalized to lowercase
letters, digits, and underscores (for example,
`org_repo_pr_115_review`), so its repository, PR, and current phase are
visible in the agent list.

Each subagent owns one exact ledger URL end to end for its current phase. For a
review phase, the same subagent must inspect the diff, verify CI and threads,
write the evidence artifact, run `record` and `gate`, perform the guarded
decision action, and verify the live result. The coordinator must not take over
a PR's gate or guarded action merely because the subagent has finished the
investigation. For a delivery phase, assign each independent merged PR to one
subagent through release identification, receipts, observation, recovery when
needed, and completion.

Never assign the same PR phase to multiple subagents. A head or base change
invalidates the worker's evidence and requires a fresh review of the new refs.
The ledger lock serializes shared ledger writes; review, CI inspection,
thread inspection, repository verification, and independent guarded actions
remain parallel. After workers finish, the coordinator re-validates and
re-synchronizes the ledger and reports the aggregated result.

## Review responsibility boundary

When CodeRabbit is configured for the repository:

- Treat CodeRabbit as the primary owner of fine-grained code-quality, style,
  naming, small-refactor, and routine maintainability feedback. Do not duplicate
  equivalent nitpicks or make them independent approval blockers.
- Verify that CodeRabbit ran against the current head and that its current-head
  findings are resolved. A green check alone does not close unresolved review
  threads; inspect the thread state separately.
- A review agent (CodeRabbit or any check named in config `review_agents`) is an
  advisory gate. When it is rate-limited, failed, or still pending past the
  timeout (`ADVISORY_TIMEOUT_MIN`), the ledger stops waiting on it; fine-grained
  quality stays out of scope either way.
- Every PR, requested or scoped, gets the same review. The agent owns exactly
  these viewpoints and never delegates them to CodeRabbit:
  1. Intent match: the implementation does what the description, commits and
     linked issue say, and nothing they do not say.
  2. Security and authorization: secrets in the diff, IAM/permission/role
     widening, removed auth checks, public exposure.
  3. Destructive change and data loss: resource delete/replace, DB/storage
     removal, irreversible operations.
  4. CI and thread state: required checks, unresolved threads, conflicts.
  5. Production impact and release safety: blast radius, rollback feasibility,
     cross-component behavior.
  6. Insider abuse: weakened audit/logging/monitoring, bypassed review,
     CODEOWNERS or branch protection, backdoor access or self-granted
     privileges.
  Never name a viewpoint or this list in author-facing text; state only the
  concrete action needed.
- Test suites, type checks, linters and builds belong to CI, and `reviewctl
  gate` reads their results. Run code only to verify a concrete problem you
  already found by reading, such as a security or authorization flaw: extract
  the head with `git -C <clone> archive <headRefOid> | tar -x -C "$(mktemp -d)"`
  and exercise just that path.
- A finding survives only when the code itself shows it: name the input, the
  path it takes through the real lines at the head, the wrong result, and what
  the PR's intent requires instead. Leave out what you could not trace: style,
  naming, structure, and risks that need a future change to matter. When a
  concern is disputed, check it again with the reply in hand and drop it if
  it does not hold. No findings is a valid result.
- Request a new test only when repository policy or required CI explicitly
  requires it.
- Avoid review drip after the author addresses requested changes. Re-review the
  requested fixes and regressions directly introduced by the new commits; do
  not turn pre-existing behavior, outside-diff cleanup, optional hardening,
  untraced hypotheses, or missing extra tests into new blockers. Add a new
  blocker only for a confirmed material runtime, security/authorization,
  data-loss, or required-CI regression introduced by the changed head.
- Validate functional or security impact before sending `request-changes`.
  A confirmed same-head change request is superseded only by evidence reviewed
  after it, for example once the author answered it. Once the author pushes a new head and fresh evidence approves it, the older-head
  request counts as satisfied and `approve` may proceed. Do not create that state for CodeRabbit-owned feedback,
  and never bypass it with an unguarded dismissal or raw review write.
- A failed or pending CI check blocks approval. If pending CI is the only
  blocker, wait for CI and retry. A pending check alone never justifies `request-changes`. A check that failed
  is a change request when I am a requested reviewer, and is only recorded when
  I am not (see "Requested vs unrequested").

This boundary never waives stale-ref checks, failed or pending required CI,
unresolved current threads, active changes requested, confirmed functional
or security findings, or any other approval gate in the policy.

## Requested vs unrequested

The queue prompt says which one applies. `targets` in `app/src/queue.ts` treats an active required request from the user, GitHub, a task or another tool, or an owned review scope, as requested.

- Unrequested (scope intake): approve when every gate passes; otherwise write nothing to the PR and `record` the verdict with what blocks it. A run that ends with only `review evidence is missing` left has not reviewed, and is resumed once.
- Requested (I am a requested reviewer): keep tracking the request until `approve` or `request-changes`. A yellow dot beside me under Reviewers means the ball is mine: every blocker, `CI failed` included, becomes a change request that lists each blocker and the action that clears it (e.g. fix the failing check), including `thread action required` on a thread that "Unresolved threads" leaves blocking. Report confirmed failures even while other checks are pending. When only pending checks remain, `request-changes` refuses the write (`wait_ci`) and the queue retries once CI settles. The queue retries a requested run that exits with the row still `queued`.

## Unresolved threads

An open thread is a question to judge, and its open state alone is never a finding. For each one, read the thread, the PR description and, when the ledger row has `ask`, the conversation behind it (`bun app/src/tasks.ts show <ask.task>`, then the live thread through its connector). An agreement I gave there binds this review.

- Settled: the code or the author's explanation answers it, it concerns another PR, or the evidence it asks for can exist only after this PR merges and the author stated the condition that keeps the interim safe. When a bot opened the thread, reply on it with the reason in one or two sentences and resolve it (`gh api graphql`, `addPullRequestReviewThreadReply` then `resolveReviewThread`, with `GHTKN_APP=<write_app>`), re-read `updatedAt` and the threads, and record the new count.
- Blocking: merging this PR causes a concrete harm that the author can remove before the merge. Record it as a finding that names the harm, and request that change. A thread a person opened stays theirs to resolve.

Before a second change request, check that the author can satisfy it now and that their latest reply does not already answer it. `request-changes` hands a second one to the escalate runner unless CI failed on a new head.

## Answer where the review was asked

A review is often asked for in a conversation as well as on GitHub, and the person waiting there does not see the verdict. After the verdict is confirmed on GitHub, find the message that asked me: the row's request, the `tasks` table, or a search for the PR through a connector under `skills/sources`. Read the thread, then follow that connector's `SOURCE.md` for how to answer. Judge from the conversation what the asker still needs: an approval alone usually takes only a reaction, a change request or another question takes a reply. When nobody asked me in a conversation, or it is already answered, post nothing.

When that thread has a task (`bun app/src/tasks.ts show <ID>`), record the outcome on it. An unreachable connector never holds the verdict: name it in the worker result.

## Dependency bot PRs

When the queue prompt says a dependency bot (dependabot, renovate) opened the PR, nobody else will answer its blockers, so act on them instead of holding:

- Clone the head branch into `respond-workspaces/<owner>/<repo>-<number>`.
- Apply every open change request and fix failing CI caused by the bump (regenerate lockfiles and exported requirements, adapt code to the new version). Stay within the dependency change; never widen the bump.
- Commit and push to the same head branch with `GHTKN_APP=<write_app>` and reply on each change request with what was done, then re-request review only if GitHub's history confirms a previous individual request to that reviewer. GitHub notifies them.
- The new head re-enters the queue; review it then. If a blocker cannot be fixed on the branch (e.g. the bump itself is unsafe), send `request-changes`/comment explaining why instead of holding silently.

## Review reporting

Report one concise disposition line, followed only by what still blocks
approval. Label each remaining item as `code change required`, `CI failed`,
`CI pending`, or `thread action required`. Omit resolved or disproven findings,
and CodeRabbit-owned fine-grained feedback. Do not repeat review history merely to show work.

## DM通知

ユーザー本人への通知は判断（decide）専用で、`app/src/decide-gh.ts` が GitHub の通知 Issue として出す。このスキルからは承認・変更依頼・保留・完了などの結果を通知しない。

## Author-facing review messages

Write every author-facing review message and change request in clear Japanese, per the "文章の規則" section of the `communication` skill.
Focus only on the concrete action the author needs to take, or—when approving—the
specific evidence that supports LGTM.

- Start with the target and the requested change, for example:
  `src/example.ts の認可チェックを、操作対象の所有者も検証する形に変更してください。`
- Add a short reason only when it is necessary to make the requested action
  unambiguous or to prevent an unsafe fix.
- Do not include greetings, review history, tool output, status summaries,
  speculative alternatives, or praise.
- When several independent changes are required, use one short bullet per
  action. Each bullet must be independently actionable.
- For an approval, write only the facts that support LGTM. Put the exact change
  and why it is safe in the first Japanese sentence of `notes`; name the
  fact you confirmed in the code in `coverage.test_evidence`. The guarded approval renders
  those facts without labels, CI status, or review-comment counts:

  ```markdown
  LGTMです。
  - <notesの先頭文>
  - <実行済み検証>
  ```

  When every gate was decided by deterministic checks alone, set
  `"deterministic": true` in the artifact; the approval body is then exactly
  `LGTM!` with no reasoning.

  Do not use a generic approval sentence, add a separate status comment, or
  repeat review history.
- Do not post a separate review comment when no author code change is requested
  (for example, while only waiting for CI).

## GitHub API budget

Every worker shares one user's GitHub rate limit (5000 REST and 5000 GraphQL
points per hour) with every other session on the same token. Spend it once:

- Repository metadata changes rarely. Read it with `gh api --cache 1h`:
  rulesets (`rules/branches/<b>`, `rulesets`), branch protection, `CODEOWNERS`,
  collaborators, workflow files, and `repos/<o>/<r>`. Never re-read it within a run.
- Fetch PR state once per step with `gh pr view <url> --json <every field you
  need>`. Do not repeat it field by field. Use one `gh api graphql` query
  rather than several REST calls for reviews, threads and checks.
- Read logs with `gh run view <id> --log-failed`, not `--log`, and only for a failed
  required check.
- On `API rate limit exceeded`, stop and exit non-zero. Do not retry in a loop.
  The queue waits for the reset before starting workers again.

## Process the queue

A queue run for one PR gets this skill, its references, the ledger row, the live PR, the open threads and the diff in its prompt: start at step 3.

1. Validate the current ledger, run direct-request sync first, validate the
   resulting unified ledger, and only then select work:

   ```bash
   bun app/src/reviewctl/cli.ts validate
   bun app/src/review-requests.ts sync
   ```

   Check the sync output before selecting work. A failed search, a missing
   `SYNC_COMPLETE` for either `direct_review_requests` or `ledger`, or a
   ledger validation error stops selection. If the only errors are
   `REQUEST_DEFERRED` events, sync exits nonzero after saving the other
   rows. Leave those new candidates for the next sync. Revalidate the
   saved ledger and continue with eligible rows only if validation passes.

   ```bash
   bun app/src/reviewctl/cli.ts validate
   GHTKN_APP=<write_app> bun app/src/reviewctl/cli.ts auto-review --execute
   bun app/src/reviewctl/cli.ts next --summary
   ```

   `auto-review` approves only PRs fully covered by a rule in
   `config/deterministic-review.json` (repository, path globs, size) with zero
   unresolved threads, through the same guarded `record`/`approve` gates. Do
   not assign rows it handled; never add rules on your own.

   Assign every row listed by `next --summary` (check its `TOTAL` line) to a
   subagent; never act on only the first row of the raw `next` output.

   `review-requests sync` batches candidate metadata through GraphQL,
   verifies direct `User` requests, adds newly scoped rows, and refreshes
   existing rows.

2. For each selected PR, verify its live base and head SHAs. Work only on the
   ledger URL. Read repository content from the local clone `gh q get
   <owner>/<repo>` provides, by SHA and without checking anything out:

   ```bash
   git -C <clone> fetch origin <baseRefOid> refs/pull/<number>/head
   git -C <clone> diff <baseRefOid>...<headRefOid>
   git -C <clone> show <headRefOid>:<path>
   git -C <clone> grep -n <pattern> <headRefOid> -- <path>
   ```

3. Restate the PR's intent from its description, commits and linked issue
   before reading the diff; when the intent stays unclear after reading all
   three and the diff, request that the author state it. Review the
   exact `baseRefOid...headRefOid` diff against that intent. Read all
   repository instructions, inspect callers, and perform a security
   diff review. Try to break the change rather than confirm it. Do
   not infer safety from file count, author, labels, prior approvals, or green
   CI; verify against the real artifact, and when a check fails, suspect your
   observation method before the system.

4. Capture the PR's `updatedAt`, then verify unresolved review threads with
   `gh api graphql` (`reviewThreads { nodes { isResolved } }`) and record
   `method: "gh"`. Record both timestamps. A changed
   `updatedAt` or unknown thread count blocks approval.

5. Before approval, identify the real release path, monitoring signals/window,
   rollback or other recovery path, and true human-only recovery boundaries.
   Include this delivery plan in the evidence artifact.

6. Read the row before reviewing. Include its `request_generation` (default 0) in the artifact. If the generation changes, review the current diff and conversations again. Write one JSON evidence artifact under `review-artifacts/`, then record it:

   ```bash
   bun app/src/reviewctl/cli.ts record \
     <PR_URL> review-artifacts/<owner>--<repo>--<number>.json
   bun app/src/reviewctl/cli.ts gate <PR_URL>
   ```

   `record` freezes a read-only copy under `review-artifacts/records/` and the
   ledger points there, so rewriting the working file later is safe.
   Run `gate` within 5 minutes of reading threads and writing the evidence;
   the limits are in `references/policy.md` (Evidence freshness).

When a prior approval has lost its evidence, reread comments, reviews and threads
since the approval, including omitted pages or truncated text, before recording a
fresh verdict. Keep the frozen delivery plan. A successful `record` returning
`approved` verifies the existing approval and needs no second post.

## Act on the decision

- `approve`: immediately run the guarded command below. It re-syncs live state,
  refuses stale evidence and binds a standing approval on this head to the current review and delivery plan. If it returns `approved`, no further post is needed. Otherwise it writes against the exact head
  `commit_id`, and leaves the row in
  `approval_pending_verification`.

  ```bash
  GHTKN_APP=<write_app> bun app/src/reviewctl/cli.ts approve \
    <PR_URL> --execute
  ```

  Then capture the new `updatedAt`, re-check review threads after the approval
  timestamp, update the same evidence artifact without changing the frozen
  delivery plan, and run `record` again. Set `reviewed_at`,
  `review_threads.verified_at`, and `review_threads.pr_updated_at` to the
  post-approval values; `record` stays at `approval_pending_verification`
  while `reviewed_at` or `verified_at` predates the approval. The original base and head must still
  match. Only the resulting `approved` action completes approval verification.
  The guard uses `gh api` only for this commit-bound mutation; it never uses it
  to retrieve repository content.

- `changes_requested`: write a concise Markdown review under
  `review-artifacts/`, then use the guarded command. It enforces ledger scope
  and a fresh SHA before writing.

  ```bash
  GHTKN_APP=<write_app> bun app/src/reviewctl/cli.ts request-changes \
    <PR_URL> review-artifacts/<owner>--<repo>--<number>-changes.md --execute
  ```

  Keep ownership with the agent, monitor for a new head or a reply from the
  author, and re-review.
  A confirmed change request remains current while its base and head remain
  unchanged; do not refresh or resend it merely because its evidence aged.

- When the code at the current head disproves every blocking finding of your own change request
  (see "Correcting an erroneous agent review" in the policy), withdraw it without
  waiting for the user. Use only the guarded command below, and state in
  `--message` which lines or which run show it.
  Bind the exact current base, head, and REST review ID printed by the ledger.
  Run it without `--execute` first and inspect the exact target. The executed
  command accepts only the row's current confirmed change request, requires
  GitHub to return that review as `DISMISSED`, verifies the dismissed review
  through `gh pr view`, and invalidates the obsolete review evidence. Withdrawal
  is not approval; re-review the current refs and retain all CI and thread gates.

  ```bash
  GHTKN_APP=<write_app> bun app/src/reviewctl/cli.ts withdraw \
    <PR_URL> --review-id <REST_REVIEW_ID> \
    --base-sha <BASE_SHA> --head-sha <HEAD_SHA> \
    --message "<concise correction>" --execute
  ```

- `review`: continue investigating. On a requested PR, decide per "Requested vs unrequested".
- `wait_ci`: leave the row at `wait_ci` for re-evaluation when CI settles. Pending CI
  alone does not justify a change request. Neither state calls for human dispatch.

- If a guarded review write has an unknown outcome, verify externally that no
  matching review was created, then reconcile the exact current-ref attempt
  before retrying:

  ```bash
  bun app/src/reviewctl/cli.ts reconcile \
    <PR_URL> --action <approve|request-changes> \
    --evidence "<how the missing write was verified>" --execute
  ```

  HTTP 4xx rejection responses other than 408 are recorded as rejected writes,
  not unknown outcomes, and do not require reconciliation.

- A row stuck in `error` with "evidence artifact changed after it was recorded"
  or "verified approval evidence cannot be changed" (confirmed approval, refs
  unchanged): never rewrite frozen evidence or edit the ledger. Run the guarded
  recovery without `--execute` first, then with it. If the approval is still
  live it rebinds the digest to the freshly verified artifact; if GitHub
  dismissed it, it resets the approval so `approve --execute` can re-approve.
  Changed refs need a normal re-review instead.

  ```bash
  bun app/src/reviewctl/cli.ts recover \
    <PR_URL> review-artifacts/<owner>--<repo>--<number>.json \
    --reviewer <APPROVER_LOGIN> --evidence "<why the artifact changed>" [--execute]
  ```

- `escalation`: write the verdict with an `escalation` reason code and detail,
  then `record`. On a first-line runner `record` hands the PR to the escalate
  runner (a stronger model) and refuses; exit without writing to the PR. The
  escalate runner never records `escalation`: it settles the reason itself and
  ends in `approve` or `request-changes`. Nothing in a review goes to a human.

## Follow merge through release

For every `merged_waiting_release` row:

1. Verify the merge SHA and load the reviewed delivery plan.
   If evidence proves that the frozen release path is incorrect, use the
   auditable `deliveryctl.ts replan` flow in
   [references/delivery-lifecycle.md](references/delivery-lifecycle.md).
   Verify each replacement against the repository and bind it to the current plan.
   The delivery queue handles missing workflows.
   Never edit the approved plan or ledger directly.
2. Observe the repository-defined release path read-only. Do not equate merge,
   artifact build, or workflow start with release success.
3. Refresh the local repository, then record `started` and final release
   receipts with the real release identity, deployed revision, and environment.
   For GitHub Actions, the recorder reads the actual workflow run. On success,
   it also proves locally that the deployed commit contains the merge SHA.
4. On success, enter the release-monitoring phase and record one observation
   from either evidence source:
   - Direct: exercise the changed function itself on the released target,
     read-only (request the production URL, open the screen, run a read
     command), and record what you expected and saw. Complete as soon as it
     passes; there is no 30-minute wait. Never generate load or change data.
   - SIEM: analyze one continuous interval of at least 30 minutes and at least
     the frozen plan's `window_minutes`, whichever is longer, with evidence for
     every planned signal.

   A target without SIEM is verified directly, never left to be abandoned.
   Record `healthy` only when no relevant problem was found; otherwise record
   `degraded` with the detected issues.
5. On degradation record impact and observed evidence. The automatic worker
   hands production actions to the owner or interactive agent via
   `bun app/src/deliveryctl.ts dispatch <PR_URL> --reason-code production-action --execute`.
   Keep these requests in the ledger. Open a corrective PR for code fixes.
   Only file an Issue if an automated coding agent can implement a specified code change with
   clear acceptance criteria. Leave rollback, production changes,
   merging and workflow reruns outside the job. Verify any observed recovery
   and record its evidence, post-recovery observation and postmortem.
   When a forward fix is safer than a revert, follow the forward-fix PR flow in
   [references/delivery-lifecycle.md](references/delivery-lifecycle.md). Keep
   the original delivery row in `recovering` until the fix is merged, released,
   and verified; an open PR is not a successful recovery receipt.
6. Run the completion gate only after all receipts exist:

   ```bash
   bun app/src/deliveryctl.ts complete <PR_URL>
   ```

Use `deliveryctl.ts record` for every receipt described in
`references/delivery-lifecycle.md`. The automatic job leaves unresolved work visible without dispatching a human.

## Monitor continuously

Run one pass from each recurring automation tick:

```bash
bun app/src/reviewctl/cli.ts monitor --once
bun app/src/deliveryctl.ts due --auto
```

`due --auto` completes `not_applicable` deliveries, records GitHub Actions
release receipts from the frozen workflow, and prints a deterministic blocker
only when it first appears or changes. The queue reads outstanding work from the ledger independently of this diagnostic output.

Process every emitted `BASE_CHANGED`, `HEAD_CHANGED`, `PR_UPDATED`, `DRAFTED`,
`CI_PENDING`, `CI_FAILED`, `CI_INVALIDATED_DECISION`,
`REVIEW_INVALIDATED_DECISION`, `CHANGES_REQUESTED`, `APPROVAL_CANDIDATE`,
`MERGED`, `CLOSED`, or `SYNC_FAILED` event in the same run. `SYNC_UNAVAILABLE`
is an agent-wide credential, network or GitHub outage: do not start per-PR work, because no live state can be read.
Read its `error` to choose the recovery:

- Ask only when the error confirms that the user must authenticate personally or obtain a new permission or SSO grant.
- A signing failure, `HTTP 401` or `Bad credentials` alone can be temporary. Let the monitor retry, as for rate limits, timeouts and connection errors. Never bypass authentication or discuss access on the PR.

The monitor emits `SYNC_UNAVAILABLE` once per distinct outage and `SYNC_FAILED` once per new error. The server rechecks on the adaptive schedule in `app/src/server.ts`. Recovery can be silent. Check the latest sync and live PR state before acting.
Never expose deterministic gate or classification logic in author-facing
review messages. The delivery queue deduplicates evidence and schedules follow-up checks. Do not start a second
persistent monitor when one already exists.
