import Formal.Issue
import Formal.Action
/-
Autonomy: "a run never needs a human to reach done" is a required property. The theorems below show the current
model violates it; each is a known gap to remove from the code, after which the theorem must be replaced by its
positive form (every agent-only run reaches done).
-/
namespace Formal.Issue

/-- Events only a human performs. -/
def Event.byHuman : Event → Bool
  | .pause | .unpause | .ownerRetry | .ownerEvidence | .ownerInfo | .ownerClose | .reopen => true
  | _ => false

/-- Reachability using agent / system events only. -/
inductive AgentReach : St → St → Prop
  | refl (s : St) : AgentReach s s
  | step {s t u : St} (e : Event) (hh : e.byHuman = false) (h : apply e s = some t) (r : AgentReach t u) :
      AgentReach s u

/-- Gap A1: in the human phase no agent event moves the run; it waits for the owner. -/
theorem gap_human_phase_stuck (s t : St) (e : Event) (hp : s.phase = .human) (hh : e.byHuman = false)
    (h : apply e s = some t) : t.phase = .human := by
  cases e <;> simp [Event.byHuman] at hh <;> simp [apply, hp, terminal] at h <;>
    (try split at h) <;> (try simp at h) <;> (try (subst h; simp [hp])) <;> (try (rcases h with ⟨_, rfl⟩; simp [hp]))

/-- Gap A2: the backlog phase likewise waits for the owner. -/
theorem gap_backlog_stuck (s t : St) (e : Event) (hp : s.phase = .backlog) (hh : e.byHuman = false)
    (h : apply e s = some t) : t.phase = .backlog := by
  cases e <;> simp [Event.byHuman] at hh <;> simp [apply, hp, terminal] at h <;>
    (try split at h) <;> (try simp at h) <;> (try (subst h; simp [hp])) <;> (try (rcases h with ⟨_, rfl⟩; simp [hp]))

theorem gap_human_closed (s u : St) (hp : s.phase = .human) (r : AgentReach s u) : u.phase = .human := by
  induction r with
  | refl => exact hp
  | step e hh h _ ih => exact ih (gap_human_phase_stuck _ _ e hp hh h)

/-- Gap A3 (counterexample to autonomy): an agent-only run from triage enters a state from which no agent-only run
reaches done. -/
theorem gap_no_autonomous_done (s : St) (hp : s.phase = .triage) :
    ∃ t, AgentReach s t ∧ ∀ u, AgentReach t u → u.phase ≠ .done := by
  refine ⟨{ s with phase := .human }, .step .triageAsk rfl (by simp [apply, hp]) (.refl _), ?_⟩
  intro u r h
  have := gap_human_closed _ u rfl r
  simp_all

end Formal.Issue

/-
Task ledger (app/src/tasks.ts). An explicit worker evaluation starts a sequence of
bounded recheck rounds. New activity or a changed question starts a new sequence.
The bound applies while the question and its source stay unchanged.
-/
namespace Formal.Task

/-- app/src/tasks.ts STALE_EVALS -/
def STALE_EVALS : Nat := 3

inductive Ball | human | done
  deriving DecidableEq, Repr

structure St where
  ball : Ball
  rechecks : Nat
  deriving DecidableEq, Repr

inductive Refresh
  | activity | dispatchChanged | dispatchSame
  deriving DecidableEq, Repr

def refresh (e : Refresh) (s : St) : St :=
  match e with
  | .dispatchSame => s
  | .activity | .dispatchChanged => { ball := .human, rechecks := 0 }

inductive Event
  | quiet          -- an unchanged interval after the worker's first evaluation
  | recheckKeep    -- the agent judges it still worth keeping (`check`)
  | recheckSettle  -- the agent settles it or gives it up as stale (`record --ball done`)
  | staleGaveUp    -- tasks.ts closeStale after STALE_EVALS rounds
  deriving DecidableEq, Repr

def apply : Event → St → Option St
  | .quiet, s =>
      if s.ball = .human ∧ 0 < s.rechecks ∧ s.rechecks < STALE_EVALS then some { s with rechecks := s.rechecks + 1 } else none
  | .recheckKeep, s =>
      if s.ball = .human ∧ s.rechecks < STALE_EVALS then some { s with rechecks := s.rechecks + 1 } else none
  | .recheckSettle, s => if s.ball = .human ∧ s.rechecks < STALE_EVALS then some { s with ball := .done } else none
  | .staleGaveUp, s => if s.ball = .human ∧ STALE_EVALS ≤ s.rechecks then some { s with ball := .done } else none

/-- A changed input requires a worker before either automatic transition is possible. -/
theorem refresh_needs_worker (e : Refresh) (s : St) (h : e ≠ .dispatchSame) :
    (refresh e s).rechecks = 0 ∧ apply .quiet (refresh e s) = none ∧
    apply .staleGaveUp (refresh e s) = none := by
  cases e <;> simp_all [refresh, apply, STALE_EVALS]

/-- Remaining rounds plus one for the close: strictly decreases on every step, 0 at done. -/
def rank (s : St) : Nat := if s.ball = .done then 0 else STALE_EVALS - s.rechecks + 1

/-- AU4 (termination): every step strictly decreases the rank, so evaluation cannot loop. -/
theorem staleBound (e : Event) (s t : St) (h : apply e s = some t) : rank t < rank s := by
  cases e <;> simp only [apply] at h <;> split at h <;> simp at h <;> subst h <;>
    rename_i hc <;> obtain ⟨hb, hr⟩ := hc <;> simp [rank, hb] <;> omega

/-- AU5 (progress): a task waiting on a human always has an agent step; it never waits for the human. -/
theorem human_has_step (s : St) (hb : s.ball = .human) : ∃ e t, apply e s = some t := by
  by_cases hr : s.rechecks < STALE_EVALS
  · exact ⟨.recheckSettle, { s with ball := .done }, by simp [apply, hb, hr]⟩
  · exact ⟨.staleGaveUp, { s with ball := .done }, by simp [apply, hb]; omega⟩

/-- AU6 (autonomy): done is the only state without a step, so every run of agent steps ends at done, within
STALE_EVALS + 1 steps. -/
theorem stuck_only_done (s : St) (h : ∀ e, apply e s = none) : s.ball = .done := by
  cases hb : s.ball
  · obtain ⟨e, t, he⟩ := human_has_step s hb; simp [h e] at he
  · rfl

/-- A primary check evaluates each due linked question once. The exit probe never counts.
Here done ends the question only. Group.canClose still checks review and reply debts. -/
def checkMember (read due : Bool) (s : St) : Option St :=
  if read && due then apply .recheckKeep s else some s

theorem linked_first_read (s : St) (h : s.ball = .human) (z : s.rechecks = 0) :
    checkMember true true s = some { s with rechecks := 1 } ∧
    checkMember false true s = some s ∧ checkMember true false s = some s := by
  simp [checkMember, apply, h, z, STALE_EVALS]

theorem linked_bound :
    (((checkMember true true ⟨.human, 0⟩).bind (apply .quiet)).bind (apply .quiet)).bind
      (apply .staleGaveUp) = some ⟨.done, STALE_EVALS⟩ := by decide

end Formal.Task
