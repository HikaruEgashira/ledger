/-
Issue stage classifier. Mirrors `issueStage` in packages/core/src/stage.ts (and the identical copy in
a host src/ledger.mjs) line for line, and `withStoredLabels`' factory:held → factory:paused view
(a host src/ledger.mjs). The conformance executable (Conformance.lean) prints this function's table over
every combination of the label vocabulary below; CI compares it with the TypeScript implementations.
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

structure IssueLike where
  state : String
  stateReason : Option String
  labels : List String

/-- ASCII lower case over the character list (structural, so the kernel can evaluate it). JavaScript's
`toLowerCase` is full Unicode; the two agree on the ASCII label vocabulary the conformance table covers. -/
def lower (s : String) : String := ⟨s.data.map Char.toLower⟩

/-- `l.startsWith("done:")` over the character list. -/
def isDoneLabel (l : String) : Bool := l.data.take 5 == "done:".data

/-- packages/core/src/stage.ts `issueStage`. The order of the `if`s is the label priority. -/
def issueStage (i : IssueLike) : IssueStage :=
  let ls := i.labels.map lower
  let has := fun (l : String) => ls.contains l
  if i.state == "closed" then
    (if i.stateReason == some "not_planned" || i.stateReason == some "duplicate" || has "factory:duplicate"
     then .closed else .completed)
  else if ls.any isDoneLabel then .verifying
  else if has "factory:paused" || has "factory:blocked" || has "needs-info" then .human_required
  else if has "factory:backlog" || has "improvement:observation" then .backlog
  else if has "factory:tracking" || has "factory:in-progress" then .in_progress
  else if has "factory:queued" || has "ready-for-doing" then .queued
  else .triage

/-- a host src/ledger.mjs `withStoredLabels`: the factory's own pause (factory:held, state store only)
reads as factory:paused. The check there is case-sensitive, so it is here too. -/
def storedView (labels : List String) : List String :=
  if labels.contains "factory:held" && !labels.contains "factory:paused" then labels ++ ["factory:paused"] else labels

def storedStage (labels : List String) : IssueStage :=
  issueStage { state := "open", stateReason := none, labels := storedView labels }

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

/-- Spec C2: an open Issue carrying a `done:` evidence label reads as verifying, whatever else it carries
(the evidence label outranks every hold label). -/
theorem done_label_verifying (i : IssueLike) (hopen : i.state ≠ "closed")
    (hdone : (i.labels.map lower).any isDoneLabel = true) :
    issueStage i = .verifying := by
  have h' : (i.state == "closed") = false := by simpa using hopen
  simp [issueStage, h', hdone]

/-- Spec C3: open, no evidence label, and factory:paused → human_required (a hold is visible on the board). -/
theorem paused_human_required (i : IssueLike) (hopen : i.state ≠ "closed")
    (hnodone : (i.labels.map lower).any isDoneLabel = false)
    (hp : (i.labels.map lower).contains "factory:paused" = true) :
    issueStage i = .human_required := by
  have h' : (i.state == "closed") = false := by simpa using hopen
  unfold issueStage; dsimp only
  simp only [h', hnodone, hp, Bool.true_or, Bool.false_eq_true, if_false, if_true]

/-- Spec C4: the factory's own hold (factory:held) is read as factory:paused by `withStoredLabels`. -/
theorem held_reads_as_paused (labels : List String) (h : labels.contains "factory:held" = true) :
    (storedView labels).contains "factory:paused" = true := by
  unfold storedView
  by_cases hp : labels.contains "factory:paused" = true
  · simp only [hp, Bool.not_true, Bool.and_false, Bool.false_eq_true, if_false]
  · have hf : labels.contains "factory:paused" = false := by simpa using hp
    simp only [h, hf, Bool.not_false, Bool.and_self, if_true]
    simp

end Formal
