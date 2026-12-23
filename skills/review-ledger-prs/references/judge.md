# Judge whether a PR is mine to review

A ledger row in `candidate` (or `queued` without a `relevance` record) came in mechanically: an explicit user URL, a review-poller scope, a GitHub review request, or a row older than this gate. Nothing about it is reviewed, approved, merged or nudged until you judge it. This run only judges; it never writes to the PR. An open PR that requests me by login is recorded as `relevant` before an agent starts, so what reaches you is usually a team request or a scope match.

The prompt normally ends with an Evidence section holding the row, the live PR and CODEOWNERS. With it, go straight to step 3, and the step 5 command is the only command you run. Steps 1 and 2 are for evidence that is missing, or truncated where it decides the verdict.

1. Read the row: `bun app/src/lib/store.ts rows pull_requests | rg '<URL>'` (intake, review_requests, scope).
2. Read the PR live with `gh pr view <URL> --json author,title,body,reviewRequests,latestReviews,files` and the CODEOWNERS of the paths it touches.
3. It is mine (`relevant`) only when the context shows the review is asked of me as a person or falls to me by role:
   - The user explicitly requested this exact URL (an active required `source: user` entry in `review_requests`, even when the original intake was a poller).
   - GitHub requests me by login, or CODEOWNERS names me for a touched path and no other owner has reviewed it.
   - A team request or scope match counts only when the PR's paths are ones I own in that team (CODEOWNERS) and no other team member is assigned or has reviewed it.
   - Otherwise it is not mine: a request to a group I belong to where someone else owns the change, a PR another reviewer is already handling, a repository outside my role, or a PR merely mentioned somewhere.
4. When unsure, it is not mine: dismissing loses nothing, a wrong review acts as me.
5. Record exactly one judgment, citing the evidence in one line:

```sh
bun app/src/reviewctl/cli.ts judge <URL> --verdict relevant --reason "<who asked me / which path I own>"
bun app/src/reviewctl/cli.ts judge <URL> --verdict dismissed --reason "<whose review it is>"
```

If a dismissal is rejected because a user request arrived during judgment, reread the row and cite that request in the judgment. Then exit. A `relevant` row is reviewed by a later run under the review skill.
