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
