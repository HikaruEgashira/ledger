/-
One queue entry against the latest observation: packages/core/src/reconcile.ts `reconcileJob` plus the plan's
re-adding of a fresh job (`freshJob`). A crash or outage can leave the entry in any state (a dead worker still marked
running, a stale head, an exhausted budget, a done hold) while the world (head, PR activity, CI, the request) moved
arbitrarily; these theorems hold for every such pair, so the next sync always lands on a sound entry.
-/
namespace Formal.Reconcile

inductive JState | waiting | running | done | exhausted
  deriving DecidableEq, Repr, Inhabited

inductive Kind | review | authored | task | judge
  deriving DecidableEq, Repr, Inhabited

/-- reconcile.ts MAX_ATTEMPTS -/
def MAX_ATTEMPTS : Nat := 3

structure Job where
  state : JState
  attempts : Nat
  head : Nat
  /-- PR activity part of the job key (`updatedAt`) -/
  act : Nat
  /-- CI outcome part of the job key (`ciKey`) -/
  ci : Nat
  kind : Kind
  /-- the worker process is still alive -/
  alive : Bool
  /-- exit code 0 -/
  clean : Bool
  rateLimited : Bool
  nudge : Bool
  deriving DecidableEq, Repr

/-- The latest observation of the world for this URL. -/
structure Target where
  head : Nat
  act : Nat
  ci : Nat
  kind : Kind
  /-- requested or editable: a silent hold is not an answer -/
  owes : Bool
  /-- the PR activity happened no later than the job's last run finished (`actAt <= finished_at`) -/
  ownAct : Bool
  deriving DecidableEq, Repr

def fresh (t : Target) : Job :=
  { state := .waiting, attempts := 0, head := t.head, act := t.act, ci := t.ci, kind := t.kind, alive := false,
    clean := false, rateLimited := false, nudge := false }

def settle (b : Job) (t : Target) : Job :=
  if b.state = .running ∧ b.clean = false ∧ b.rateLimited = true then
    { b with state := .waiting, attempts := b.attempts - 1, alive := false, rateLimited := false }
  else if b.state = .running ∧ b.clean = false ∧ b.nudge = true then
    { b with state := .waiting, attempts := b.attempts - 1, alive := false }
  else if b.state = .running then
    let ok := b.clean && !(b.kind == .review && t.owes)
    { b with state := if ok then .done else if b.attempts ≥ MAX_ATTEMPTS then .exhausted else .waiting, alive := false }
  else if b.kind = .review ∧ t.owes = true ∧ b.state = .done then
    { b with state := if b.attempts ≥ MAX_ATTEMPTS then .exhausted else .waiting }
  else if (b.kind = .authored ∨ b.kind = .judge) ∧ b.state = .done then
    { b with state := if b.attempts ≥ MAX_ATTEMPTS then .exhausted else .waiting }
  else b

def ownWrite (j : Job) (t : Target) : Bool :=
  j.kind == .review && (j.state == .running || t.ownAct) && j.clean && t.head == j.head && t.ci == j.ci

def step : Option Job → Option Target → Option Job
  | none, none => none
  | none, some t => some (fresh t)
  | some j, ot =>
    if j.state = .running ∧ j.alive = true then some j
    else match ot with
      | none => none
      | some t =>
        if t.head ≠ j.head ∨ ((t.act ≠ j.act ∨ t.ci ≠ j.ci) ∧ ownWrite j t = false) then some (fresh t)
        else some (settle (if ownWrite j t then { j with act := t.act, ci := t.ci } else j) t)

theorem settle_not_running (b : Job) (t : Target) : (settle b t).state ≠ .running := by
  unfold settle; repeat' split
  all_goals (try simp_all)
  all_goals (split <;> simp)

theorem settle_attempts (b : Job) (t : Target) : (settle b t).attempts ≤ b.attempts := by
  unfold settle; repeat' split
  all_goals simp
  all_goals omega

theorem settle_kind (b : Job) (t : Target) : (settle b t).kind = b.kind := by
  unfold settle; repeat' split
  all_goals simp

theorem settle_owed (b : Job) (t : Target) (hk : b.kind = .review) (ho : t.owes = true) :
    (settle b t).state ≠ .done := by
  unfold settle; repeat' split
  all_goals simp_all

/-- The shape of every non-trivial step: kept alive, fresh, or settled. -/
theorem step_some (j : Job) (t : Target) :
    step (some j) (some t) =
      if j.state = .running ∧ j.alive = true then some j
      else if t.head ≠ j.head ∨ ((t.act ≠ j.act ∨ t.ci ≠ j.ci) ∧ ownWrite j t = false) then some (fresh t)
      else some (settle (if ownWrite j t then { j with act := t.act, ci := t.ci } else j) t) := by
  simp only [step]

/-- Spec RC1: every target the world still shows has an entry after the sync; no work is lost. -/
theorem tracked (j : Option Job) (t : Target) : step j (some t) ≠ none := by
  cases j with
  | none => simp [step]
  | some j => rw [step_some]; repeat' split
              all_goals try simp

/-- Spec RC2: an entry whose target vanished is dropped, unless its worker is still alive. -/
theorem vanished (j : Job) : step (some j) none = if j.state = .running ∧ j.alive = true then some j else none := by
  simp only [step]

/-- Spec RC3 (self-stabilization): whatever state an entry was left in, once the world shows a new head, or new
activity or CI that its own review did not cause, the entry is exactly the one a fresh start would build. -/
theorem converges (j : Job) (t : Target) (hdead : ¬(j.state = .running ∧ j.alive = true))
    (hw : t.head ≠ j.head ∨ ((t.act ≠ j.act ∨ t.ci ≠ j.ci) ∧ ownWrite j t = false)) :
    step (some j) (some t) = step none (some t) := by
  rw [step_some, if_neg hdead, if_pos hw]; rfl

/-- Spec RC4 (crash safety): a worker that died is never left marked running, whatever the world shows. -/
theorem dead_not_running (j : Option Job) (t : Target) (r : Job) (h : step j (some t) = some r)
    (hdead : ∀ x, j = some x → x.alive = false) : r.state ≠ .running := by
  cases j with
  | none => simp [step, fresh] at h; subst h; simp
  | some j =>
    have ha := hdead j rfl
    rw [step_some] at h
    have hn : ¬(j.state = .running ∧ j.alive = true) := by simp [ha]
    rw [if_neg hn] at h
    split at h
    · simp at h; subst h; simp [fresh]
    · simp at h; subst h; exact settle_not_running _ _

/-- Spec RC5: a review I owe never settles as done: an owed silent hold is retried or exhausted, never closed. -/
theorem owed_not_done (j : Option Job) (t : Target) (r : Job) (h : step j (some t) = some r)
    (hk : r.kind = .review) (ho : t.owes = true) (hlive : ¬(r.state = .running ∧ r.alive = true)) :
    r.state ≠ .done := by
  cases j with
  | none => simp [step, fresh] at h; subst h; simp
  | some j =>
    rw [step_some] at h
    split at h
    · simp at h; subst h; simp_all
    · split at h
      · simp at h; subst h; simp [fresh]
      · simp at h; subst h
        rw [settle_kind] at hk
        apply settle_owed _ _ _ ho
        split <;> simp_all

/-- Spec RC6: reconciliation never spends budget; attempts grow only when a waiting job is started. -/
theorem attempts_not_grow (j : Job) (t : Target) (r : Job) (h : step (some j) (some t) = some r) :
    r.attempts ≤ j.attempts := by
  rw [step_some] at h
  split at h
  · simp at h; subst h; exact Nat.le_refl _
  · split at h
    · simp at h; subst h; simp [fresh]
    · simp at h; subst h
      refine Nat.le_trans (settle_attempts _ _) ?_
      split <;> simp

/-- The queue's post-processing of a clean exit while the error group is still present. -/
def unresolvedTriage (attempts : Nat) : JState :=
  if attempts ≥ MAX_ATTEMPTS then .exhausted else .waiting

/-- Spec RC7: diagnosis alone cannot settle a group whose error persists. -/
theorem unresolved_triage_not_done (attempts : Nat) : unresolvedTriage attempts ≠ .done := by
  unfold unresolvedTriage
  split <;> simp

end Formal.Reconcile
