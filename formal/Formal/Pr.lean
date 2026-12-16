/-
PR ledger rows: packages/core/src/pr.ts (ACTIVE_STATUSES, ALL_STATUSES, PRE_MERGE, invalidate) and the review worker
of a host scripts/review_worker.py (DECISIONS, RELEASE_WAITING, RELEASE_TIMEOUT, release_action).
The status vocabularies are compared with the code by the conformance check.
-/
namespace Formal.Pr

def ACTIVE_STATUSES : List String :=
  ["candidate", "queued", "reviewing", "waiting_ci", "changes_requested", "ready_to_approve", "approval_pending_verification",
   "approved", "human_required", "merged_waiting_release", "release_in_progress", "post_release_monitoring",
   "recovering", "recovered_monitoring", "error"]
def TERMINAL_STATUSES : List String := ["completed", "closed", "delivery_abandoned", "dismissed"]
def ALL_STATUSES : List String := ACTIVE_STATUSES ++ TERMINAL_STATUSES
def PRE_MERGE : List String :=
  ["queued", "reviewing", "waiting_ci", "changes_requested", "ready_to_approve", "approval_pending_verification",
   "approved", "human_required", "error"]
/-- scripts/review_worker.py DECISIONS (agent decision → row status) -/
def DECISIONS : List (String × String) :=
  [("approve", "ready_to_approve"), ("request_changes", "changes_requested"), ("wait_ci", "waiting_ci"),
   ("human_required", "human_required")]
/-- scripts/review_worker.py RELEASE_WAITING -/
def RELEASE_WAITING : List String := ["merged_waiting_release", "release_in_progress"]
/-- scripts/review_worker.py RELEASE_TIMEOUT (hours) -/
def RELEASE_TIMEOUT_HOURS : Nat := 24

/-- Spec P1: active and terminal statuses are disjoint, so a completed / closed / abandoned row is never worked on. -/
theorem terminal_not_active : ∀ s ∈ TERMINAL_STATUSES, s ∉ ACTIVE_STATUSES := by decide

/-- Spec P2: every pre-merge status is an active status. -/
theorem pre_merge_active : ∀ s ∈ PRE_MERGE, s ∈ ACTIVE_STATUSES := by decide

/-- Spec P3: a review decision always lands on a pre-merge active status (never on a terminal one, never past
merge): approval is not merge. -/
theorem decisions_pre_merge : ∀ d ∈ DECISIONS, d.2 ∈ PRE_MERGE := by decide

/-- Spec P4: release waiting statuses are post-merge. -/
theorem release_waiting_post_merge : ∀ s ∈ RELEASE_WAITING, s ∈ ACTIVE_STATUSES ∧ s ∉ PRE_MERGE := by decide

/-- pr.ts `invalidate` as applied to pre-merge rows: a head change, draft, CI completion, request, reopen or owner
answer sends a pre-merge row back to queued; a merged row is not reopened by it. -/
def onInvalidation (status : String) : String := if status ∈ PRE_MERGE then "queued" else status

/-- Spec P5: invalidation never resurrects a terminal row and never moves a merged row back before merge. -/
theorem invalidation_keeps_post_merge (s : String) (h : s ∉ PRE_MERGE) : onInvalidation s = s := by
  simp [onInvalidation, h]

/-- scripts/review_worker.py `release_action`: `some reason` = complete the row. -/
def releaseAction (status : String) (containsMerge : Bool) (waitedHours : Nat) (signalled : Bool) : Option String :=
  if status ∉ RELEASE_WAITING then none
  else if containsMerge then some "deploy-includes-merge"
  else if waitedHours ≤ RELEASE_TIMEOUT_HOURS then none
  else some (if signalled then "release-timeout-without-merge" else "no-deploy-signal-timeout")

/-- Spec P6 (release liveness): a merged row waiting for release completes once a deploy contains the merge, and in
any case once RELEASE_TIMEOUT has passed; it never waits forever. -/
theorem release_completes (st : String) (c : Bool) (w : Nat) (sg : Bool) (h : st ∈ RELEASE_WAITING)
    (hw : c = true ∨ RELEASE_TIMEOUT_HOURS < w) : (releaseAction st c w sg).isSome = true := by
  unfold releaseAction
  rcases hw with hc | hw
  · simp [h, hc]
  · cases c <;> simp [h] ; omega

/-- Spec P7: a merged row is not completed early: without a deploy signal it waits the full RELEASE_TIMEOUT. -/
theorem release_not_early (st : String) (w : Nat) (sg : Bool) (hw : w ≤ RELEASE_TIMEOUT_HOURS) :
    releaseAction st false w sg = none := by
  unfold releaseAction; split <;> simp [hw]

/-- app/src/reviewctl `judge`: the agent's relevance judgment is the only edge out of `candidate`. -/
def judge (status : String) (relevant : Bool) : String :=
  if status = "candidate" then (if relevant then "queued" else "dismissed") else status

/-- J1: a candidate leaves only by judgment: relevant enters review, not relevant ends without any outward act. -/
theorem judge_candidate (r : Bool) : judge "candidate" r = (if r then "queued" else "dismissed") := by simp [judge]

/-- J2: a head change or draft never skips the judgment: an unjudged candidate stays a candidate. -/
theorem candidate_survives_invalidation : onInvalidation "candidate" = "candidate" := by decide

/-- J3: dismissed is terminal. -/
theorem dismissed_terminal : "dismissed" ∈ TERMINAL_STATUSES ∧ "dismissed" ∉ ACTIVE_STATUSES := by decide

end Formal.Pr
