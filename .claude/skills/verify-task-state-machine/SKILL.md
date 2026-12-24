---
name: verify-task-state-machine
description: "Check a change against the Lean 4 proofs of the ledger/host task state machine (Issue stage, holds, retries, dispatch, verification, PR statuses). Use when a change touches packages/core/src/stage.ts, pr.ts, holds.ts, or the host's stage, admission, intake, dispatch, reconciliation or review code listed below."
---

# Verify the task state machine

The proofs live in `formal/` of HikaruEgashira/ledger. The spec ↔ theorem table, the fairness assumptions F0/F1 and
the scope are in `docs/formal-verification.md`. Read that table before you judge a failure.

## Does my change touch verified code?

The examples below match the TypeScript implementation checked by `tests/formal-conformance.test.ts`.

| Code | Lean |
|---|---|
| ledger `packages/core/src/stage.ts` `issueStage`, `IssueFactoryState`, `ISSUE_STAGES` | `formal/Formal/Stage.lean` `issueStage`, `FactoryState` |
| ledger `packages/core/src/pr.ts` `ACTIVE_STATUSES`, `ALL_STATUSES`, `PRE_MERGE`, `invalidate` | `formal/Formal/Pr.lean` |
| ledger `packages/core/src/holds.ts` `HUMAN_HOLD_LABEL`, `BOT_HOLD_LABEL` | `model.json` `hold_labels` |
| a host's `src/ledger.ts` `issueStage`, `issueStageOf`, status sets | `Stage.lean` `issueStage`; `Pr.lean` |
| a host's `src/admission.ts` `REPAIR_ATTEMPTS`, `MAX_RETIREMENTS`, `MAX_PROGRESS_RETIREMENTS` and `src/reconcile.ts` `MANUAL_RETRY_LIMIT` | `formal/Formal/Issue.lean` constants, `fail` |
| a host's `scripts/intake-apply-plan.ts` `charged`, backlog after `MAX_RETIREMENTS`, request-info | `Issue.lean` `fail`, `triageAsk`, `ownerInfo` |
| a host's `src/invoke.ts` `AGENT_KINDS`, `providerHold`, `repositoryHolds` | `Issue.lean` `dispatch` guard (S2) |
| a host's `src/reconcile.ts` `REFUSAL_PROBE_MS`, `refusalState`, `markRefusal`, `triageHold` | `Issue.lean` `refuse`, `holdExpire`; fairness F1 |
| a host `src/modelTiers.ts` `RECURRENCE_LADDER` | `formal/Formal/Ladder.lean` |
| a host's `scripts/review-decision.ts` `DECISIONS`, `src/ledger.ts` `RELEASE_WAITING`, `scripts/review-sweep.ts` `RELEASE_TIMEOUT_HOURS` | `Pr.lean` |
| ledger `packages/core/src/review-request.ts` `reviewRequests`, `isRequested`, `scopeOf`, `peers`, `takenByOther`, `admitted`, `holdSettles`; `app/src/queue.ts` `targets`, `plan` silent hold | `formal/Formal/Review.lean`; `model.json` `review_table`, `taken_table`, `row_table`, `peers_table`, `hold_table` |

A change also counts when it adds a new path that writes these labels or fields (a new event), even in another file.

## Run the check

```sh
cd formal && ./check.sh
```

It builds every proof (`lake build`, toolchain pinned by `formal/lean-toolchain`), rejects `sorry` / `axiom` /
`native_decide`, prints each theorem's axioms (`Axioms.lean`) and allows only `propext`, `Classical.choice`,
`Quot.sound`, regenerates `conformance/model.json` and fails if it was stale, then runs
`conformance/check-core.ts` with bun against `packages/core/src`. Install Lean with elan (`nix shell nixpkgs#elan` works). About 30 s warm.

On a host, run `tests/formal-conformance.test.ts`. It compares the host's stage function with the Lean `stage_table`, whose
rows are the stored fields (`factory_intakes`, `factory_flags`). A host that takes input as labels maps them to these
fields and tests that mapping itself. With `CI=1` it compares the fixture with `formal/conformance/model.json` from the
`core-v<version>` tag corresponding to the host's `@hikae/ledger-core` dependency.

## Reading a failure

- `check-core.ts` / `formal-conformance.test.ts` prints the first differing row (state, reason, factory state, code vs
  Lean). Replay it against the code: if the code's answer is what was intended (commit message, tests, docs say so),
  the promise changed — update `Stage.lean` (or `Pr.lean`), fix the proofs it breaks, regenerate `model.json`, then
  refresh the host fixture with `bun scripts/refresh-formal-fixture.ts` when the host adopts that core release. If not, it is a bug in the code: report it, do not edit Lean.
- A proof error after you changed `Formal/*.lean` means the new model breaks a spec. Tell the counterexample in the
  code's words (which event from which state). Never weaken a theorem or add a hypothesis to make it pass without the
  evidence that the promise changed; never add `sorry`.
- A constant mismatch (e.g. `MAX_RETIREMENTS`) changes the bounds of S4 and the rank in `Liveness.lean`; update the
  Lean constant, then re-run — omega re-checks the arithmetic.

## When the change is intended

Update the model from the code (one indivisible code step = one `Event`), rerun, then break it once on purpose (e.g.
drop the `s.paused = false` guard of `dispatch`: `holds_block_dispatch` must fail) and restore. Update `formal/coverage.json`, the examples
above and the spec table in `docs/formal-verification.md`, then move the sync commit.

## Sync

`formal/coverage.json` is the source of truth for covered code and sync commits (`sync.ledger` and `sync.host`).

Move a sync commit only after `./check.sh` passes and you have read that the model still describes the code at the new
commit.
