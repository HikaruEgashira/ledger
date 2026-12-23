/-
PR ledger rows: packages/core/src/pr.ts (ACTIVE_STATUSES, ALL_STATUSES, PRE_MERGE, invalidate) and the review worker
of a host (scripts/review-decision.ts, src/ledger.ts and scripts/review-sweep.ts).
The status vocabularies are compared with the code by the conformance check.
-/
namespace Formal.Pr

def ACTIVE_STATUSES : List String :=
  ["candidate", "queued", "reviewing", "waiting_ci", "changes_requested", "ready_to_approve", "approval_pending_verification",
   "approved", "escalation", "merged_waiting_release", "release_in_progress", "post_release_monitoring",
   "recovering", "recovered_monitoring", "error"]
def TERMINAL_STATUSES : List String := ["completed", "closed", "delivery_abandoned", "dismissed"]
def ALL_STATUSES : List String := ACTIVE_STATUSES ++ TERMINAL_STATUSES
def PRE_MERGE : List String :=
  ["queued", "reviewing", "waiting_ci", "changes_requested", "ready_to_approve", "approval_pending_verification",
   "approved", "escalation", "error"]
/-- scripts/review-decision.ts DECISIONS (agent decision → row status) -/
def DECISIONS : List (String × String) :=
  [("approve", "ready_to_approve"), ("request_changes", "changes_requested"), ("wait_ci", "waiting_ci"),
   ("escalation", "escalation")]
/-- src/ledger.ts RELEASE_WAITING -/
def RELEASE_WAITING : List String := ["merged_waiting_release", "release_in_progress"]
/-- scripts/review-sweep.ts RELEASE_TIMEOUT_HOURS -/
def RELEASE_TIMEOUT_HOURS : Nat := 24

/-- Investigation thresholds in minutes. They never terminate tracking. Release success and recovery success
both start a fresh observation window. Active recovery has no deadline. -/
def investigationOverdue (recovering : Bool) (elapsed : Nat) (window : Option Nat) : Bool :=
  !recovering && decide (elapsed > match window with
    | none => 7 * 1440
    | some minutes => minutes + 3 * 1440)

theorem delivery_window (elapsed minutes : Nat) (h : elapsed ≤ minutes) :
    investigationOverdue false elapsed (some minutes) = false := by
  simp [investigationOverdue]; omega

theorem delivery_bounded (elapsed : Nat) (h : elapsed > 7 * 1440) :
    investigationOverdue false elapsed none = true := by
  simp [investigationOverdue]; omega

theorem recovery_active (elapsed : Nat) (window : Option Nat) :
    investigationOverdue true elapsed window = false := by simp [investigationOverdue]

/-- An inaccessible observation alone holds an investigation. Other gaps still need work. -/
def observationHold (monitoring onlyObservation missingReader : Bool) : Bool :=
  monitoring && onlyObservation && missingReader

theorem actionable_gap (monitoring missingReader : Bool) :
    observationHold monitoring false missingReader = false := by simp [observationHold]

theorem reader_restored (monitoring onlyObservation : Bool) :
    observationHold monitoring onlyObservation false = false := by simp [observationHold]

/-- Spec P1: active and terminal statuses are disjoint, legacy abandonments with a plan can still be reconciled. -/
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

/-- scripts/review-sweep.ts `settleRelease`: `some reason` = complete the row. -/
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

/-- pr.ts `rejudge`: a request that arrived after the judgment sends a dismissed row back to the judge. -/
def rejudge (status : String) (requestedAfter : Bool) : String :=
  if status = "dismissed" ∧ requestedAfter = true then "candidate" else status

/-- J4: a dismissal older than a request to me is judged again; it never enters review without that judgment. -/
theorem dismissed_rejudged : rejudge "dismissed" true = "candidate" := by decide

/-- J5: a dismissal that already saw the request stands, and no other status is touched. -/
theorem rejudge_only_stale_dismissal (s : String) (r : Bool) (h : s ≠ "dismissed" ∨ r = false) : rejudge s r = s := by
  rcases h with h | h <;> simp [rejudge, h]

/-- J3: dismissed is terminal: only a later request (`rejudge`) or a task handover leaves it. -/
theorem dismissed_terminal : "dismissed" ∈ TERMINAL_STATUSES ∧ "dismissed" ∉ ACTIVE_STATUSES := by decide

end Formal.Pr
