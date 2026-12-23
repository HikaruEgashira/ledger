/-
What a PR waits on: packages/core/src/review-gate.ts (effective, decideGates, composeDecisions, stackDecision).
A gate comes from any provider (CI, a review agent such as CodeRabbit, CODEOWNERS, draft, a stack's members); its
source is a name the decision never reads. required gates hold the verdict; advisory ones help when they answer and
drop out when they fail, cannot answer (rate limit, outage), or stay pending past the timeout.
-/
namespace Formal.Gate

inductive State | pass | pending | fail | unavailable
  deriving DecidableEq, Repr, Inhabited

structure Gate where
  source : String
  required : Bool
  state : State
  /-- minutes in the current state -/
  age : Nat
  deriving DecidableEq, Repr

/-- review-gate.ts ADVISORY_TIMEOUT_MIN -/
def ADVISORY_TIMEOUT_MIN : Nat := 60

inductive Decision | go | wait | blocked
  deriving DecidableEq, Repr, Inhabited

/-- `none` = the gate dropped out of the decision. -/
def effective (t : Nat) (g : Gate) : Option State :=
  if g.required then some g.state
  else match g.state with
    | .pending => if g.age > t then none else some .pending
    | _ => none

def isBad : Option State → Bool
  | some .fail | some .unavailable => true
  | _ => false

def isPending : Option State → Bool
  | some .pending => true
  | _ => false

def decide (t : Nat) (gs : List Gate) : Decision :=
  if gs.any (fun g => isBad (effective t g)) then .blocked
  else if gs.any (fun g => isPending (effective t g)) then .wait
  else .go

def compose (ds : List Decision) : Decision :=
  if ds.contains .blocked then .blocked else if ds.contains .wait then .wait else .go

/-- Spec G1: only a required gate can block, and exactly when it fails or its provider cannot answer. -/
theorem blocked_iff (t : Nat) (gs : List Gate) :
    decide t gs = .blocked ↔ ∃ g ∈ gs, g.required = true ∧ (g.state = .fail ∨ g.state = .unavailable) := by
  have key : ∀ g : Gate, isBad (effective t g) = true ↔ g.required = true ∧ (g.state = .fail ∨ g.state = .unavailable) := by
    intro ⟨s, r, st, a⟩
    cases r <;> cases st <;> simp [effective, isBad] <;> split <;> simp [isBad]
  unfold decide
  constructor
  · intro h
    split at h
    · rename_i hb; obtain ⟨g, hg, hb⟩ := List.any_eq_true.mp hb; exact ⟨g, hg, (key g).mp hb⟩
    · split at h <;> cases h
  · rintro ⟨g, hg, hr⟩
    rw [if_pos (List.any_eq_true.mpr ⟨g, hg, (key g).mpr hr⟩)]

/-- Spec G2: an advisory gate that answered, failed, or cannot answer never changes the decision. -/
theorem advisory_settled_ignored (t : Nat) (g : Gate) (gs : List Gate) (hr : g.required = false)
    (hs : g.state ≠ .pending) : decide t (g :: gs) = decide t gs := by
  have : effective t g = none := by
    obtain ⟨s, r, st, a⟩ := g; simp at hr hs; subst hr; cases st <;> simp_all [effective]
  simp [decide, List.any_cons, this, isBad, isPending]

/-- Spec G3 (liveness): once every required gate passes, the PR goes as soon as each advisory gate is past its
timeout, whatever state the review agents are stuck in. -/
theorem goes_after_timeout (t : Nat) (gs : List Gate)
    (hreq : ∀ g ∈ gs, g.required = true → g.state = .pass)
    (hadv : ∀ g ∈ gs, g.required = false → g.age > t) : decide t gs = .go := by
  have hn : ∀ g ∈ gs, effective t g = none ∨ effective t g = some .pass := by
    intro ⟨s, r, st, a⟩ hg
    cases r
    · have := hadv _ hg rfl; cases st <;> simp_all [effective]
    · have := hreq _ hg rfl; simp_all [effective]
  have hb : gs.any (fun g => isBad (effective t g)) = false := by
    simp only [List.any_eq_false]; intro g hg; rcases hn g hg with h | h <;> simp [h, isBad]
  have hp : gs.any (fun g => isPending (effective t g)) = false := by
    simp only [List.any_eq_false]; intro g hg; rcases hn g hg with h | h <;> simp [h, isPending]
  simp [decide, hb, hp]

/-- Spec G4: a required gate still pending never lets the PR go. -/
theorem required_pending_not_go (t : Nat) (gs : List Gate) (g : Gate) (hg : g ∈ gs) (hr : g.required = true)
    (hs : g.state = .pending) : decide t gs ≠ .go := by
  have hp : gs.any (fun g => isPending (effective t g)) = true :=
    List.any_eq_true.mpr ⟨g, hg, by simp [effective, hr, hs, isPending]⟩
  unfold decide; split
  · simp
  · simp [hp]

/-- Spec G5: the decision never reads a gate's source, so any provider enters through the same shape. -/
theorem source_irrelevant (t : Nat) (f : String → String) (gs : List Gate) :
    decide t (gs.map fun g => { g with source := f g.source }) = decide t gs := by
  simp [decide, List.any_map, Function.comp_def, effective]

/-- Spec G6: a composite (stack) goes exactly when every member goes. -/
theorem compose_go_iff (ds : List Decision) : compose ds = .go ↔ ∀ d ∈ ds, d = .go := by
  unfold compose
  cases hb : ds.contains Decision.blocked
  · cases hw : ds.contains Decision.wait
    · simp only [Bool.false_eq_true, if_false, true_iff]
      intro d hd
      cases d
      · rfl
      · have := List.contains_iff_mem.mpr hd; rw [hw] at this; cases this
      · have := List.contains_iff_mem.mpr hd; rw [hb] at this; cases this
    · simp only [Bool.false_eq_true, if_false, if_true]
      constructor
      · intro h; cases h
      · intro h; cases h _ (List.contains_iff_mem.mp hw)
  · simp only [if_true]
    constructor
    · intro h; cases h
    · intro h; cases h _ (List.contains_iff_mem.mp hb)

structure StackFacts where
  baseKnown : Bool
  single : Bool
  branching : Bool
  rootOnDefault : Bool
  isTop : Bool
  members : List Decision
  deriving DecidableEq, Repr

inductive StackPlan | single | stack | skip
  deriving DecidableEq, Repr

def stackDecision (f : StackFacts) : StackPlan :=
  if !f.baseKnown then .skip
  else if f.single then .single
  else if f.branching || !f.rootOnDefault || !f.isTop then .skip
  else if compose f.members = .go then .stack else .skip

/-- Spec G7: a stack is acted on only from its top, only as a line rooted on the default branch, and only when every
member goes; a draft or waiting member holds the whole stack. -/
theorem stack_iff (f : StackFacts) :
    stackDecision f = .stack ↔ f.baseKnown = true ∧ f.single = false ∧ f.branching = false ∧
      f.rootOnDefault = true ∧ f.isTop = true ∧ ∀ d ∈ f.members, d = .go := by
  obtain ⟨b, s, br, r, top, ms⟩ := f
  rw [← compose_go_iff]
  cases b <;> cases s <;> cases br <;> cases r <;> cases top <;> simp [stackDecision] <;> split <;> simp_all

end Formal.Gate
