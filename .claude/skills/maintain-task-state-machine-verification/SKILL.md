---
name: maintain-task-state-machine-verification
description: "Bring the Lean proofs of the ledger/remote-host task state machine (formal/) back in line after merges that changed covered code without running verify-task-state-machine. Use after core releases, the remote host refactors of heal/intake/invoke/reconcile/review_worker, or when asked whether the model is still true to the code."
---

# Maintain the task state machine verification

Follows pstack `maintain-formal-verification-skill`. Edit only `formal/`, `docs/formal-verification.md`, the two
skills and the remote host's `tests/fixtures/formal/model.json` / `tests/formal-conformance.test.mjs`. Product fixes go in a
separate change.

1. Read `.claude/skills/verify-task-state-machine/SKILL.md`: coverage table and sync commits.
2. Run `formal/check.sh` as it is and record the result (a pass only says the old description holds).
3. Read every change to covered code since the sync commits:
   `git log --oneline 5e37e69..origin/main -- packages/core/src` here and
   `gh api repos/<remote-host-repo>/compare/<sync>...main --jq '.files[].filename'` filtered to the covered files, plus
   any new writer of the stage labels, holds or retry counters. Classify each as no effect / model no longer
   describes the code / promise changed on purpose (cite the evidence) / promise may be broken.
4. Update `Formal/*.lean` from the code before rerunning; keep one code step as one `Event`; keep the bounds.
5. Rerun `./check.sh`. On pass, break the updated part once and confirm a theorem fails. On fail, replay the
   counterexample against the real code: impossible in the code → fix the model; possible → it is a bug; name the
   commit, tell the steps, file an Issue in the owning repo (the remote host repo for its code).
6. Regenerate `formal/conformance/model.json`, copy it to the remote host's `tests/fixtures/formal/model.json` in the same
   wave, move the sync commits in the verify skill, and report per check: in sync / updated / bug / blocked.
