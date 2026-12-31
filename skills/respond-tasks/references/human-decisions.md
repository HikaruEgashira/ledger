# Human decisions

Shared by every respond worker (work-tool tasks and own PRs). `<ctl>` is the item's command: `bun app/src/tasks.ts` for tasks, `bun app/src/authored-prs.ts` for own PRs. `<ref>` is the task id or PR URL.

## Before dispatching

Read `logs/decision-memory.md` (the human's past answers, generalized). If a rule there decides the question, act on it as if the human had answered and name the rule in your note or comment; dispatch only when no rule applies.

When you would recommend one option, do not dispatch: carry it out and name it in your note or comment as `推奨を採用: <option> (<one-line reason>)`. The exceptions still go to the human: an irreversible action, or speaking for the user on commitment, money, people or policy. Dispatch those with the recommended option first and `（推奨）` appended to it.

Never block on the human for reversible work. The human supervises asynchronously: proceed, present the result, and let them course-correct after the fact. A wrong reversible decision costs less than a stalled item.

- A fork that reading or running something can settle is not a question. Read the whole item and what it links to, run the command, or build the smallest probe, then decide and name the evidence in your note.
- Asked whether to do something, give your real judgment. Declining, or "this does not earn its place", is a valid outcome and needs no dispatch.
- Do not dispatch to confirm what the thread or the decision memory already settles, or to ask permission for a step inside the stated intent.

## Escalation scope

Only these reach the human; everything else is carried out with the recommended option and a one-line reason in the note:

| `--kind` | When |
| --- | --- |
| `cost` | New spend over 100 USD/month (`--monthly-usd` estimate). Security measures (GuardDuty, Security Hub, ...) at or under it are enabled without asking |
| `irreversible` | Deleting data, transfer, making something public |
| `policy` | A direction the user has not set and no plan settles |
| `auth` | Only authentication the user must perform personally or a new permission or SSO grant. For automatic retry of temporary signing or access failures, use `--ball mine --blocked-on <source-or-tool>` for tasks or `park <URL> --note "retry: <step>"` for authored PRs (tried again after an hour). Never bypass controls or reply about access in the source |
| `others` | Other people's property |

Before dispatching, search the existing plans (roadmap issues, plan issues under `plan_owners`):

```sh
bun app/src/escalation.ts search <words>          # prints: search<TAB><id>, then the hits
bun app/src/escalation.ts resolved <id> <ref> --by <plan url>   # a plan already decides it: follow it, link it in the note
```

Supply a valid `--kind`, a `--plan-search <id>` at most 2 hours old and, for `cost`, a monthly estimate. If the kind is missing or invalid, retry with the applicable kind. If none applies and the decision is reversible, take the recommended option and leave a one-line reason in the note. For a missing or invalid estimate or a missing, invalid or stale plan search, correct the input or repeat the search and retry dispatch. Do not act until the required decision arrives. Follow stop instructions on rate limits and hand-offs. A refusal for verified cost at or under 100 USD/month settles only the cost question. Irreversible actions still require human approval.

landing-zone PRs may be merged bypassing the code owner approval. `bun app/src/escalation.ts stats` prints the weekly count and the share settled by plans. `bun app/src/human-waits.ts` prints how long questions stayed on the human: the median and longest wait of the questions answered each week, and the age of each open one. A Hold counts as an answer; auto-decided and withdrawn questions, and questions asked before the time was recorded, are left out.

## Dispatch

Dispatch instead of acting when the next step needs a decision only the user can make (commitment, priority, people, money, policy), an irreversible action, data whose security level forbids the destination, confirmed personal authentication or a new permission grant, or you are still unsure what is asked after reading the whole item and what it links to. Irreversible means force-push, deleting data, and messages that speak for the user to people outside the item; autonomy never extends to these.

Dispatch only questions you cannot recommend an answer to, or the exceptions above. Phrase it as a closed question in Japanese the human answers with one click on the ledger card or its side panel: one question plus 2-4 concrete, mutually exclusive options, each an action you can carry out as written (e.g. "Pin to a commit SHA", "Keep the floating tag"). The dashboard adds `Retry` and `Hold` for all questions and `Close PR` for authored PRs only.

```sh
<ctl> dispatch <ref> --kind <kind> --plan-search <id> --reason "<question>" --option "<A>（推奨）" --option "<B>"
<ctl> dispatch <ref> --kind <kind> --plan-search <id> --reason "<question>" --option "<A>" --option "<B>" --no-recommend "<why no option can be recommended>"
```

The command refuses a dispatch that neither marks one option `（推奨）` nor says why none can be recommended. A marked option that is reversible and does not speak for the user is not a question: carry it out instead.

`app/src/decide-gh.ts` puts the question on GitHub (a bot Issue in `notify_repo`, the user assigned, plus the user assigned on the target Issue/PR) and reads the answer from that Issue's comments; do not notify the user yourself.

## Carrying out an answer

An answer to your earlier question (the task's `answer`, or `bun app/src/authored-prs.ts decision <URL>` for the current head) is the instruction for this run: carry out its `choice` (it may be free text instead of one of your options) and do not dispatch the same question again. When the answer is to wait (for an approval, a reviewer, a base fix, red CI), the waiting is the carried-out answer: for own PRs run `park <ref> --note "<answer>"` (when a CI failure is accepted, match its `ci-failure` ID in `check <URL>`, use `suppress-ci <URL> --check-id "<id>" --reason "<accepted decision>"`, then `check <URL>` again and handle any other failures before parking), never dispatch again asking how to stop the queue. Dispatch a new question only when the answer cannot be carried out and you cannot recommend a way around the blocker. `Retry` means retry with a fresh look; dispatch again only for a new question.

## Report back to the decide Issue

When this run carried out a human decision, comment on the Issue where it was asked with one line in Japanese: what you did or why nothing was needed, followed by every related link (the comments, PRs, Jira issues, pages you touched or relied on) as short Markdown links (`[repo#number](url)`, Jira key).

```sh
bun app/src/decide-gh.ts thread <ref>   # prints: repo<TAB>issue<TAB>choice
gh issue comment <issue> -R <repo> --body "<line>"
```

No Issue printed: skip.
