---
name: verify-task-state-machine
description: "Check a change against the Lean 4 proofs of the ledger/remote-host task state machine (Issue stage, holds, retries, dispatch, verification, PR statuses). Use when a change touches packages/core/src/stage.ts, pr.ts, holds.ts, or the remote host's src/ledger.mjs issueStage/withStoredLabels, src/invoke.mjs AGENT_KINDS/providerHold, src/reconcile.mjs refusal or triage holds, scripts/heal.py retry constants, scripts/intake.py retirement/backlog logic, scripts/review_worker.py DECISIONS/release_action."
---

# Verify the task state machine

The proofs live in `formal/` of HikaruEgashira/ledger. The spec ↔ theorem table, the fairness assumptions F0/F1 and
the scope are in `docs/formal-verification.md`. Read that table before you judge a failure.

## Does my change touch verified code?

Covered code (sync commit below):

| Code | Lean |
|---|---|
| ledger `packages/core/src/stage.ts` `issueStage`, `ISSUE_STAGES` | `formal/Formal/Stage.lean` `issueStage` |
| ledger `packages/core/src/pr.ts` `ACTIVE_STATUSES`, `ALL_STATUSES`, `PRE_MERGE`, `invalidate` | `formal/Formal/Pr.lean` |
| ledger `packages/core/src/holds.ts` `HUMAN_HOLD_LABEL`, `BOT_HOLD_LABEL` | `model.json` `hold_labels` |
| the remote host's `src/ledger.mjs` `issueStage`, `withStoredLabels`, status sets | `Stage.lean` `issueStage`, `storedView`; `Pr.lean` |
| the remote host's `scripts/heal.py` `REPAIR_ATTEMPTS`, `MAX_RETIREMENTS`, `MAX_PROGRESS_RETIREMENTS`, `MANUAL_RETRY_LIMIT`, `retire_terminal_issue` | `formal/Formal/Issue.lean` constants, `fail` |
| the remote host's `scripts/intake.py` `charged`, backlog after `MAX_RETIREMENTS`, request-info | `Issue.lean` `fail`, `triageAsk`, `ownerInfo` |
| the remote host's `src/invoke.mjs` `AGENT_KINDS`, `providerHold`, `repositoryHolds` | `Issue.lean` `dispatch` guard (S2) |
| the remote host's `src/reconcile.mjs` `REFUSAL_PROBE_MS`, `refusalState`, `markRefusal`, `triageHold` | `Issue.lean` `refuse`, `holdExpire`; fairness F1 |
| the remote host model routing recurrence ladder (`RECURRENCE_LADDER`, in progress) | `formal/Formal/Ladder.lean` |
| the remote host's `scripts/review_worker.py` `DECISIONS`, `RELEASE_WAITING`, `RELEASE_TIMEOUT`, `release_action` | `Pr.lean` |

A change also counts when it adds a new path that writes these labels or fields (a new event), even in another file.

## Run the check

```sh
cd formal && ./check.sh
```

It builds every proof (`lake build`, toolchain pinned by `formal/lean-toolchain`), rejects `sorry` / `axiom` /
`native_decide`, prints each theorem's axioms (`Axioms.lean`) and allows only `propext`, `Classical.choice`,
`Quot.sound`, regenerates `conformance/model.json` and fails if it was stale, then builds `packages/core` and runs
`conformance/check-core.mjs`. Install Lean with elan (`nix shell nixpkgs#elan` works). About 30 s warm.

On the remote host: run its `tests/formal-conformance.test.mjs`
(with `CI=1` it also compares the fixture with ledger main).

## Reading a failure

- `check-core.mjs` / `formal-conformance.test.mjs` prints the first differing row (state, reason, labels, code vs
  Lean). Replay it against the code: if the code's answer is what was intended (commit message, tests, docs say so),
  the promise changed — update `Stage.lean` (or `Pr.lean`), fix the proofs it breaks, regenerate `model.json`, and copy
  it to the remote host's `tests/fixtures/formal/model.json`. If not, it is a bug in the code: report it, do not edit Lean.
- A proof error after you changed `Formal/*.lean` means the new model breaks a spec. Tell the counterexample in the
  code's words (which event from which state). Never weaken a theorem or add a hypothesis to make it pass without the
  evidence that the promise changed; never add `sorry`.
- A constant mismatch (e.g. `MAX_RETIREMENTS`) changes the bounds of S4 and the rank in `Liveness.lean`; update the
  Lean constant, then re-run — omega re-checks the arithmetic.

## When the change is intended

Update the model from the code (one indivisible code step = one `Event`), rerun, then break it once on purpose (e.g.
drop the `s.paused = false` guard of `dispatch`: `holds_block_dispatch` must fail) and restore. Update the coverage
table above and the spec table in `docs/formal-verification.md`, then move the sync commit.

## Sync

- ledger: `5e37e69` (core 0.1.0, `@hikae/ledger-core`)
- remote host: `f227816`

Move a sync commit only after `./check.sh` passes and you have read that the model still describes the code at the new
commit.
