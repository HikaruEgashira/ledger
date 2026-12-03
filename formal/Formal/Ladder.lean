/-
Recurrence escalation ladder (gh-intel/hikaevi model routing). When the same Issue fingerprint recurs, the next run
moves one rung up a finite ladder of (model, effort); past the top rung the chain escalates to a human: dispatch
stops, the Issue is held (factory:held) and surfaced on #decide. A verified done resets the chain to the bottom.

The theorems hold for every finite ladder; `RECURRENCE_LADDER` is the table the conformance check compares with the
code's table.
-/
namespace Formal.Ladder

structure Rung where
  model : String
  effort : String
  deriving DecidableEq, Repr

/-- The ladder as shipped in gh-intel/hikaevi src/modelTiers.json (2026-12-04): the one rung between opus/low and
mythos/low is opus/high. -/
def RECURRENCE_LADDER : List Rung :=
  [⟨"haiku", "high"⟩, ⟨"haiku", "xhigh"⟩, ⟨"sonnet", "high"⟩, ⟨"opus", "low"⟩, ⟨"opus", "high"⟩,
   ⟨"mythos", "low"⟩, ⟨"mythos", "medium"⟩, ⟨"mythos", "high"⟩]

/-- Where a fingerprint's chain stands: on rung `i`, escalated to a human, or done (verified). -/
inductive Chain
  | rung (i : Nat)
  | human
  | done
  deriving DecidableEq, Repr

inductive Ev
  | recur        -- the same fingerprint recurred (the run did not fix it)
  | verifiedDone -- the verification path confirmed the fix
  | reappear     -- the fingerprint shows up again after a verified done: a new chain
  deriving DecidableEq, Repr

def step (len : Nat) : Ev → Chain → Chain
  | .recur, .rung i => if i + 1 < len then .rung (i + 1) else .human
  | .recur, c => c
  | .verifiedDone, .rung _ => .done
  | .verifiedDone, c => c
  | .reappear, .done => .rung 0
  | .reappear, c => c

/-- Dispatch is allowed only on a rung: never while escalated to a human, never after done. -/
def dispatchable : Chain → Bool
  | .rung _ => true
  | _ => false

/-- Spec R1 (monotone): within a chain a recurrence moves strictly up, never down. -/
theorem recur_monotone (len i j : Nat) (h : step len .recur (.rung i) = .rung j) : i < j := by
  simp only [step] at h; split at h
  · injection h with h; omega
  · cases h

/-- Spec R2 (bounded): from a rung on the ladder every step stays on the ladder. -/
theorem step_bounded (len : Nat) (hl : 0 < len) (e : Ev) (c : Chain) (hc : ∀ i, c = .rung i → i < len) :
    ∀ j, step len e c = .rung j → j < len := by
  intro j h
  cases e <;> cases c <;> simp only [step] at h
  case recur.rung i => split at h <;> (try injection h with h) <;> first | omega | cases h
  case recur.human => cases h
  case recur.done => cases h
  case verifiedDone.rung => cases h
  case verifiedDone.human => cases h
  case verifiedDone.done => cases h
  case reappear.rung i => injection h with h; subst h; exact hc _ rfl
  case reappear.human => cases h
  case reappear.done => injection h with h; omega

/-- Spec R5 (escalation stops dispatch): a human-escalated chain is not dispatched and stays escalated under
further recurrences. -/
theorem human_not_dispatched : dispatchable .human = false := rfl
theorem human_absorbs_recur (len : Nat) : step len .recur .human = .human := rfl

def run (len : Nat) : List Ev → Chain → Chain
  | [], c => c
  | e :: es, c => run len es (step len e c)

theorem run_recur_human (len k : Nat) : run len (List.replicate k .recur) .human = .human := by
  induction k with
  | zero => rfl
  | succ k ih => simp only [List.replicate, run, step]; exact ih

/-- k recurrences from rung i (on the ladder) land on rung i + k, or on human past the top. -/
theorem run_recurs (len k i : Nat) (hi : i < len) :
    run len (List.replicate k .recur) (.rung i) = (if i + k < len then .rung (i + k) else .human) := by
  induction k generalizing i with
  | zero => simp [run, hi]
  | succ k ih =>
    simp only [List.replicate, run, step]
    by_cases h1 : i + 1 < len
    · rw [if_pos h1, ih (i + 1) h1]
      have : i + 1 + k = i + (k + 1) := by omega
      rw [this]
    · rw [if_neg h1, run_recur_human]
      rw [if_neg (by omega)]

/-- Spec R3 (bounded attempts, termination): a chain started on the bottom rung reaches human escalation after
exactly `len` unfixed recurrences, so it ends in done (verifiedDone) or human escalation, after at most `len` runs. -/
theorem chain_terminates (len : Nat) (hl : 0 < len) :
    run len (List.replicate len .recur) (.rung 0) = .human := by
  rw [run_recurs len len 0 hl, if_neg (by omega)]

/-- Spec R4 (reset only after verified done): a chain returns to the bottom rung only from done. -/
theorem reset_only_after_done (len : Nat) (e : Ev) (c : Chain) (h : step len e c = .rung 0)
    (hc : c ≠ .rung 0) : c = .done := by
  cases e <;> cases c
  case recur.rung i => simp only [step] at h; split at h <;> simp_all
  case reappear.done => rfl
  case verifiedDone.done => rfl
  case recur.done => rfl
  all_goals simp_all [step]

theorem ladder_length : RECURRENCE_LADDER.length = 8 := rfl

end Formal.Ladder
