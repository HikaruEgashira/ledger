/-
One request living in several places: app/src/tasks.ts `groups`, `settleMembers`, `merge`, `record`,
`reply`. A primary (a system of record such as a Jira ticket) leads the group; a member is the same request in a
conversation (a Slack thread). A request can be resolved by merged PRs or by work that needs no PR. The worker of the primary does the work; the person who asked in the conversation is owed
a reply there, and only a posted reply discharges that.
-/
namespace Formal.Group

inductive Ball | triage | mine | theirs | done
  deriving DecidableEq, Repr, Inhabited

/-- Evidence verified at reply time. A note qualifies only when no PR was supplied. -/
inductive Resolution | mergedPRs | documentedWithoutPR
  deriving DecidableEq, Repr

structure Member where
  ball : Ball
  /-- A person asked me there: not a system of record, not `via: keyword`, not a watched person's (`for`). -/
  conversation : Bool
  /-- `owes`: a reply is owed in the member's own thread. -/
  owes : Bool
  /-- Every supplied PR is merged, or a nonempty note records the resolution without a PR. -/
  fulfilled : Bool
  replied : Bool
  deriving DecidableEq, Repr

structure State (n : Nat) where
  m : Fin n → Member
  primaryDone : Bool

inductive Event (n : Nat)
  /-- `settleMembers`: the primary's run covered its members. -/
  | group (i : Fin n)
  /-- Slack: a new message in the member's thread (`merge` with newer activity). -/
  | activity (i : Fin n)
  /-- The reply command has verified the evidence for this request. -/
  | settle (i : Fin n) (evidence : Resolution)
  /-- `reply`: the reply is posted in the member's thread. -/
  | reply (i : Fin n)
  /-- Any other way a member becomes done: `record --ball done`, a sync reporting done. -/
  | close (i : Fin n)
  /-- `record <primary> --ball done`. -/
  | primaryDone

def upd {n : Nat} (s : State n) (i : Fin n) (f : Member → Member) : State n :=
  { s with m := fun j => if j = i then f (s.m i) else s.m j }

def step {n : Nat} (s : State n) : Event n → Option (State n)
  | .group i =>
    if (s.m i).ball = .done then none
    else some (upd s i fun x =>
      if x.conversation then { x with ball := .theirs, owes := true } else { x with ball := .done })
  | .activity i => some (upd s i fun x => { x with ball := .triage })
  | .settle i _ => some (upd s i fun x => { x with fulfilled := true })
  | .reply i =>
    if (s.m i).owes ∧ (s.m i).fulfilled then
      some (upd s i fun x => { x with owes := false, replied := true, ball := .done })
    else none
  | .close i => if (s.m i).owes then none else some (upd s i fun x => { x with ball := .done })
  | .primaryDone => if ∀ i, (s.m i).owes = false then some { s with primaryDone := true } else none

/-- An owed reply keeps its member open, and only a conversation is ever owed one. -/
def Inv {n : Nat} (s : State n) : Prop :=
  ∀ i, (s.m i).owes = true → (s.m i).ball ≠ .done ∧ (s.m i).conversation = true

@[simp] theorem upd_self {n : Nat} (s : State n) (i : Fin n) (f) : (upd s i f).m i = f (s.m i) := by simp [upd]
@[simp] theorem upd_other {n : Nat} (s : State n) (i j : Fin n) (f) (h : j ≠ i) : (upd s i f).m j = s.m j := by
  simp [upd, h]

/-- Spec GR1: whatever happens, an owed reply never sits on a closed member. -/
theorem step_inv {n : Nat} (s s' : State n) (e : Event n) (hi : Inv s) (h : step s e = some s') : Inv s' := by
  intro j hj
  cases e with
  | group i =>
    simp only [step] at h; split at h <;> simp at h; subst h
    by_cases hji : j = i
    · subst hji; have hij := hi j; simp at hj ⊢; split at hj <;> simp_all
    · simp [hji] at hj ⊢; exact hi j hj
  | activity i =>
    simp [step] at h; subst h
    by_cases hji : j = i
    · subst hji; simp at hj ⊢; exact (hi j hj).2
    · simp [hji] at hj ⊢; exact hi j hj
  | settle i evidence =>
    simp [step] at h; subst h
    by_cases hji : j = i
    · subst hji; simp at hj ⊢; exact hi j hj
    · simp [hji] at hj ⊢; exact hi j hj
  | reply i =>
    simp only [step] at h; split at h <;> simp at h; subst h
    by_cases hji : j = i
    · subst hji; simp at hj
    · simp [hji] at hj ⊢; exact hi j hj
  | close i =>
    simp only [step] at h; split at h <;> simp at h; subst h
    by_cases hji : j = i
    · subst hji; simp_all
    · simp [hji] at hj ⊢; exact hi j hj
  | primaryDone =>
    simp only [step] at h; split at h <;> simp at h; subst h; exact hi j hj

/-- Spec GR2: grouping never closes a conversation someone asked me in: it waits for the outcome and owes a reply. -/
theorem group_owes_conversation {n : Nat} (s s' : State n) (i : Fin n) (hc : (s.m i).conversation = true)
    (h : step s (.group i) = some s') : (s'.m i).owes = true ∧ (s'.m i).ball = .theirs := by
  simp only [step] at h; split at h <;> simp at h; subst h; simp [hc]

/-- Spec GR3: an owed reply is discharged only by posting it, and only with evidence of resolution. -/
theorem discharge_only_by_reply {n : Nat} (s s' : State n) (e : Event n) (i : Fin n) (ho : (s.m i).owes = true)
    (h : step s e = some s') (h' : (s'.m i).owes = false) :
    e = .reply i ∧ (s.m i).fulfilled = true ∧ (s'.m i).replied = true := by
  cases e with
  | group k =>
    simp only [step] at h; split at h <;> simp at h; subst h
    by_cases hik : i = k
    · subst hik; simp at h'; split at h' <;> simp_all
    · simp [hik] at h'; simp_all
  | activity k =>
    simp [step] at h; subst h
    by_cases hik : i = k
    · subst hik; simp at h'; simp_all
    · simp [hik] at h'; simp_all
  | settle k evidence =>
    simp [step] at h; subst h
    by_cases hik : i = k
    · subst hik; simp at h'; simp_all
    · simp [hik] at h'; simp_all
  | reply k =>
    simp only [step] at h; split at h <;> simp at h; subst h
    by_cases hik : i = k
    · subst hik; simp_all
    · simp [hik] at h'; simp_all
  | close k =>
    simp only [step] at h; split at h <;> simp at h; subst h
    by_cases hik : i = k
    · subst hik; simp_all
    · simp [hik] at h'; simp_all
  | primaryDone =>
    simp only [step] at h; split at h <;> simp at h; subst h; simp_all

/-- Spec GR4: the primary (the ticket) is closed only after every reply its members are owed was posted. -/
theorem primary_done_needs_replies {n : Nat} (s s' : State n) (h : step s .primaryDone = some s') :
    ∀ i, (s.m i).owes = false := by
  simp only [step] at h; split at h <;> simp at h; assumption

/-- Spec GR5: a new message in the thread reopens the member for triage and keeps the owed reply. -/
theorem activity_keeps_owes {n : Nat} (s s' : State n) (i : Fin n) (h : step s (.activity i) = some s') :
    (s'.m i).ball = .triage ∧ (s'.m i).owes = (s.m i).owes := by
  simp [step] at h; subst h; simp

/-- Spec GR6: fulfillment requires evidence of merged PRs or a documented resolution without a PR. -/
theorem fulfilled_only_by_evidence {n : Nat} (s s' : State n) (e : Event n) (i : Fin n)
    (hf : (s.m i).fulfilled = false) (h : step s e = some s') (h' : (s'.m i).fulfilled = true) : ∃ evidence, e = .settle i evidence := by
  cases e with
  | settle k evidence =>
    by_cases hik : i = k
    · subst hik; exact ⟨evidence, rfl⟩
    · simp [step] at h; subst h; simp [hik] at h'; simp_all
  | group k =>
    simp only [step] at h; split at h <;> simp at h; subst h
    by_cases hik : i = k
    · subst hik; simp at h'; split at h' <;> simp_all
    · simp [hik] at h'; simp_all
  | activity k =>
    simp [step] at h; subst h
    by_cases hik : i = k
    · subst hik; simp at h'; simp_all
    · simp [hik] at h'; simp_all
  | reply k =>
    simp only [step] at h; split at h <;> simp at h; subst h
    by_cases hik : i = k
    · subst hik; simp at h'; simp_all
    · simp [hik] at h'; simp_all
  | close k =>
    simp only [step] at h; split at h <;> simp at h; subst h
    by_cases hik : i = k
    · subst hik; simp at h'; simp_all
    · simp [hik] at h'; simp_all
  | primaryDone =>
    simp only [step] at h; split at h <;> simp at h; subst h; simp_all

/-- Spec GR7 (progress): once the resolution is documented, posting the owed reply is always possible. -/
theorem reply_enabled {n : Nat} (s : State n) (i : Fin n) (ho : (s.m i).owes = true) (hf : (s.m i).fulfilled = true) :
    (step s (.reply i)).isSome = true := by
  simp [step, ho, hf]

def run {n : Nat} : State n → List (Event n) → Option (State n)
  | s, [] => some s
  | s, e :: es => (step s e).bind (run · es)

/-- Spec GR8: over any run, an owed reply that is gone was posted in the thread. -/
theorem run_discharge {n : Nat} (s s' : State n) (es : List (Event n)) (i : Fin n) (ho : (s.m i).owes = true)
    (h : run s es = some s') (h' : (s'.m i).owes = false) : Event.reply i ∈ es := by
  induction es generalizing s with
  | nil => simp [run] at h; subst h; simp_all
  | cons e es ih =>
    simp only [run, Option.bind_eq_some] at h
    obtain ⟨t, ht, hr⟩ := h
    cases hto : (t.m i).owes
    · exact List.mem_cons.mpr (Or.inl (discharge_only_by_reply s t e i ho ht hto).1.symm)
    · exact List.mem_cons_of_mem _ (ih t hto hr)

/-- Completion checks the observed version and obligations before and after grouping. -/
def canClose (sameVersion waitingBefore waitingAfter memberDecision owes deliveryPending : Bool) : Bool :=
  sameVersion && !waitingBefore && !waitingAfter && !memberDecision && !owes && !deliveryPending

theorem close_requires_clear_group (v b a d o p : Bool) :
    canClose v b a d o p = true ↔ v = true ∧ b = false ∧ a = false ∧ d = false ∧ o = false ∧ p = false := by
  simp [canClose, and_assoc]

end Formal.Group
