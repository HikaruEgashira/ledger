/-
The verdict a review row may take: packages/core/src/review-action.ts `reviewAction`. Facts are read off the row,
the live PR (whatever it is now) and the review evidence; `failed` / `pending` come from required gates only
(Formal.Gate), so a stalled review agent never appears here.
-/
namespace Formal.Action

inductive Verdict | approve | changesRequested | humanRequired
  deriving DecidableEq, Repr, Inhabited
inductive Act | review | changesRequested | humanRequired | waitCi | approve
  deriving DecidableEq, Repr, Inhabited

structure Facts where
  artifact : Bool
  integrity : Bool
  verdict : Verdict
  draft : Bool
  mergeHard : Bool
  mergeLazy : Bool
  failed : Bool
  pending : Bool
  changeActive : Bool
  threads : Bool
  blocking : Bool
  incident : Bool
  incomplete : Bool
  deriving DecidableEq, Repr

def reviewAction (f : Facts) : Act :=
  if !f.artifact then .review
  else if f.integrity then .review
  else if f.verdict = .changesRequested then .changesRequested
  else
    let nonCi := f.draft || f.mergeHard || f.threads
    if f.verdict = .humanRequired then
      if f.incident then .humanRequired
      else if f.changeActive || f.blocking then .changesRequested
      else if f.failed then (if nonCi then .review else .waitCi)
      else if f.pending then .waitCi
      else if nonCi || f.mergeLazy || f.incomplete then (if nonCi || f.incomplete then .review else .waitCi)
      else .humanRequired
    else if f.changeActive || f.blocking then .changesRequested
    else if f.failed then (if nonCi then .review else .waitCi)
    else if nonCi || f.mergeLazy || f.pending then (if nonCi then .review else .waitCi)
    else .approve

/-- Spec E1: approval happens exactly when fresh evidence approves, the PR is ready and mergeable as computed, no
required gate failed or is pending, no change request or blocking finding is active and every thread is resolved. -/
theorem approve_iff (f : Facts) :
    reviewAction f = .approve ↔ f.artifact = true ∧ f.integrity = false ∧ f.verdict = .approve ∧ f.draft = false ∧
      f.mergeHard = false ∧ f.mergeLazy = false ∧ f.failed = false ∧ f.pending = false ∧ f.changeActive = false ∧
      f.threads = false ∧ f.blocking = false := by
  obtain ⟨a, i, v, d, mh, ml, fl, p, c, t, b, inc, icp⟩ := f
  cases v <;> revert a i d mh ml fl p c t b inc icp <;> decide

/-- Spec E2: request-changes never restates CI: it needs the evidence, an active change request, or a blocking finding. -/
theorem changes_not_from_ci (f : Facts) (h : reviewAction f = .changesRequested) :
    f.verdict = .changesRequested ∨ f.changeActive = true ∨ f.blocking = true := by
  obtain ⟨a, i, v, d, mh, ml, fl, p, c, t, b, inc, icp⟩ := f
  revert h
  cases v <;> revert a i d mh ml fl p c t b inc icp <;> decide

/-- Spec E3: waiting on CI happens only when CI or GitHub's lazy mergeability is all that is left: never for a draft,
a computed merge block, or open threads. -/
theorem wait_only_ci (f : Facts) (h : reviewAction f = .waitCi)
    (hx : ¬(f.verdict = .humanRequired ∧ f.pending = true)) :
    f.draft = false ∧ f.mergeHard = false ∧ f.threads = false ∧ (f.failed = true ∨ f.pending = true ∨ f.mergeLazy = true) := by
  obtain ⟨a, i, v, d, mh, ml, fl, p, c, t, b, inc, icp⟩ := f
  revert h hx
  cases v <;> revert a i d mh ml fl p c t b inc icp <;> decide

/-- Spec E4: missing, mismatched, future or stale evidence always sends the row back to review. -/
theorem bad_evidence_reviews (f : Facts) (h : f.artifact = false ∨ f.integrity = true) : reviewAction f = .review := by
  rcases h with h | h <;> simp [reviewAction, h]

/-- Spec E5: a draft is never approved, whatever else holds. -/
theorem draft_never_approved (f : Facts) (h : f.draft = true) : reviewAction f ≠ .approve := by
  intro ha; have := ((approve_iff f).mp ha).2.2.2.1; simp_all

/-- Spec E6: incident coordination always goes to a human once the evidence is sound. -/
theorem incident_human (f : Facts) (ha : f.artifact = true) (hi : f.integrity = false)
    (hv : f.verdict = .humanRequired) (hn : f.incident = true) : reviewAction f = .humanRequired := by
  simp [reviewAction, ha, hi, hv, hn]

/-- Spec E7 (recorded, not a promise): with human_required evidence, pending CI is waited on before anything else,
so a draft, a computed merge block or open threads are not reported while CI runs; the row returns to review once CI
settles (E3 then applies). -/
theorem human_pending_waits (f : Facts) (ha : f.artifact = true) (hi : f.integrity = false)
    (hv : f.verdict = .humanRequired) (hn : f.incident = false) (hc : f.changeActive = false) (hb : f.blocking = false)
    (hf : f.failed = false) (hp : f.pending = true) : reviewAction f = .waitCi := by
  simp [reviewAction, ha, hi, hv, hn, hc, hb, hf, hp]

end Formal.Action
