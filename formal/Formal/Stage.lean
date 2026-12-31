/-
Issue stage classifier. Mirrors `issueStage` in packages/core/src/stage.ts. The conformance executable
(Conformance.lean) prints its table over every combination of the stored fields below. No label name appears here:
a host that takes input as labels maps them to these fields and tests that mapping itself.
-/
namespace Formal

inductive IssueStage
  | triage | queued | in_progress | verifying | human_required | backlog | completed | closed
  deriving DecidableEq, Repr

def IssueStage.name : IssueStage → String
  | .triage => "triage" | .queued => "queued" | .in_progress => "in_progress" | .verifying => "verifying"
  | .human_required => "human_required" | .backlog => "backlog" | .completed => "completed" | .closed => "closed"

/-- Same order as `ISSUE_STAGES` in packages/core/src/stage.ts. -/
def ISSUE_STAGES : List IssueStage :=
  [.triage, .queued, .in_progress, .verifying, .human_required, .backlog, .completed, .closed]

def IssueStage.isTerminal : IssueStage → Bool
  | .completed | .closed => true
  | _ => false

/-- ASCII lower case over the character list (structural, so the kernel can evaluate it), used for logins in Review.lean.
JavaScript's `toLowerCase` is full Unicode; the two agree on the ASCII names the conformance tables cover. -/
def lower (s : String) : String := ⟨s.data.map Char.toLower⟩

/-- `IssueFactoryState.intake`. -/
inductive Intake
  | queued | backlog | duplicate
  deriving DecidableEq, Repr

/-- `IssueFactoryState` in packages/core/src/stage.ts: the factory state as stored fields (absent = none / false). -/
structure FactoryState where
  intake : Option Intake := none
  ready : Bool := false
  tracking : Bool := false
  evidence : Bool := false
  paused : Bool := false
  held : Bool := false
  blocked : Bool := false
  needsInfo : Bool := false
  deriving DecidableEq, Repr

structure IssueLike where
  state : String
  stateReason : Option String
  factory : FactoryState

/-- Waiting for a person: any of the four holds. -/
def FactoryState.onHold (f : FactoryState) : Bool := f.paused || f.held || f.blocked || f.needsInfo

/-- packages/core/src/stage.ts `issueStage`. The order of the `if`s is the precedence. -/
def issueStage (i : IssueLike) : IssueStage :=
  let f := i.factory
  if i.state == "closed" then
    (if i.stateReason == some "not_planned" || i.stateReason == some "duplicate" || f.intake == some .duplicate
     then .closed else .completed)
  else if f.evidence then .verifying
  else if f.onHold then .human_required
  else if f.intake == some .backlog then .backlog
  else if f.tracking then .in_progress
  else if f.intake == some .queued || f.ready then .queued
  else .triage

/-! ### Specs on the classifier -/

/-- Spec C1: an Issue reads as terminal (completed / closed) exactly when GitHub says it is closed. -/
theorem issueStage_terminal_iff (i : IssueLike) :
    (issueStage i).isTerminal = true ↔ i.state = "closed" := by
  unfold issueStage
  by_cases h : i.state = "closed"
  · simp only [h, beq_self_eq_true, if_true]
    split <;> simp [IssueStage.isTerminal]
  · have h' : (i.state == "closed") = false := by simpa using h
    simp only [h', Bool.false_eq_true, if_false]
    constructor
    · intro ht; exfalso
      repeat' (first | (split at ht) | simp [IssueStage.isTerminal] at ht)
    · intro hc; exact absurd hc h

/-- Spec C2: an open Issue with completion evidence reads as verifying, whatever else is set (the evidence outranks
every hold). -/
theorem evidence_verifying (i : IssueLike) (hopen : i.state ≠ "closed") (he : i.factory.evidence = true) :
    issueStage i = .verifying := by
  have h' : (i.state == "closed") = false := by simpa using hopen
  simp [issueStage, h', he]

/-- Spec C3: open, no evidence, and on hold → human_required (a hold is visible on the board). -/
theorem hold_human_required (i : IssueLike) (hopen : i.state ≠ "closed")
    (hnoev : i.factory.evidence = false) (hh : i.factory.onHold = true) :
    issueStage i = .human_required := by
  have h' : (i.state == "closed") = false := by simpa using hopen
  simp [issueStage, h', hnoev, hh]

/-- Spec C4: the factory's own hold reads like a person's pause. -/
theorem held_reads_as_paused (i : IssueLike) :
    issueStage { i with factory := { i.factory with held := true } } =
      issueStage { i with factory := { i.factory with paused := true } } := by
  simp [issueStage, FactoryState.onHold]

/-- Spec C6: a native GitHub duplicate closure is not completed work, whatever the factory state. -/
theorem duplicate_closed (i : IssueLike) (hclosed : i.state = "closed")
    (hduplicate : i.stateReason = some "duplicate") : issueStage i = .closed := by
  simp [issueStage, hclosed, hduplicate]

end Formal
