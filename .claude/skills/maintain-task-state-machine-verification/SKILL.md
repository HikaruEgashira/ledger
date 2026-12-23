---
name: maintain-task-state-machine-verification
description: "Bring the Lean proofs of the ledger/host task state machine (formal/) back in line after merges that changed covered code without running verify-task-state-machine. Use after core releases, a host refactor of admission, intake, dispatch, reconciliation or review, or when asked whether the model is still true to the code."
---

# Maintain the task state machine verification

Follows pstack `maintain-formal-verification-skill`. Edit only `formal/`, `docs/formal-verification.md`, the two
skills and a host's `tests/fixtures/formal/model.json` / `tests/formal-conformance.test.ts`. Product fixes go in a
separate change.

1. Read `.claude/skills/verify-task-state-machine/SKILL.md` and the coverage and sync commits in `formal/coverage.json`.
2. Run `formal/check.sh` as it is and record the result (a pass only says the old description holds).
3. Read every change to covered code since the sync commits (`<sync>`, from `formal/coverage.json` under `sync`):
   `git log --oneline <sync>..origin/main -- packages/core/src app/src/queue.ts` here and
   `gh api repos/<host-repo>/compare/<sync>...main --jq '.files[].filename'` filtered to the covered files, plus
   any new writer of the stage labels, holds or retry counters. Classify each as no effect / model no longer
   describes the code / promise changed on purpose (cite the evidence) / promise may be broken.
4. Update `Formal/*.lean` from the code before rerunning; keep one code step as one `Event`; keep the bounds.
5. Rerun `./check.sh`. On pass, break the updated part once and confirm a theorem fails. On fail, replay the
   counterexample against the real code: impossible in the code → fix the model; possible → it is a bug; name the
   commit, tell the steps, file an Issue in the owning repo (a host repo for its code).
6. Regenerate `formal/conformance/model.json`, update the sync commits in `formal/coverage.json` and report each check
   as in sync / updated / bug / blocked.
7. When a host adopts the corresponding `@hikae/ledger-core` release, run `bun scripts/refresh-formal-fixture.ts`
   in that host. It reads the version in the host's package.json and fetches the model from `core-v<version>`.
   A refresh that reports drift writes `tests/fixtures/formal/model.json` and exits 1. Review the change, rerun
   the refresh to confirm a match and run `bun test tests/formal-conformance.test.ts`.
