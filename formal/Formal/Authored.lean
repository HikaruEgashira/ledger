/-
My own PRs: packages/core/src/authored.ts (classify, ball) and review-gate.ts (stackOf). The chain is built from
whatever base/head refs GitHub shows now, including cycles and forks left by force-pushes or re-targeting.
-/
import Formal.Gate

namespace Formal.Authored

inductive Mergeable | mergeable | conflicting | unknown
  deriving DecidableEq, Repr, Inhabited
inductive MergeState | clean | hasHooks | dirty | blocked | behind | blockedThreads | other
  deriving DecidableEq, Repr, Inhabited
inductive Checks | none | success | failure | error | pending | expected
  deriving DecidableEq, Repr, Inhabited

structure Responded where
  approved : Bool
  canPush : Bool
  deriving DecidableEq, Repr

structure PrFacts where
  draft : Bool
  mergeable : Mergeable
  state : MergeState
  checks : Checks
  responded : List Responded
  pending : Nat
  deriving DecidableEq, Repr

inductive Reason | mergeable | draft | conflicting | ciFailed | reRequest | needsReviewer | waitingCi
    | reviewRequested | blocked | behind | unresolvedThreads
  deriving DecidableEq, Repr, Inhabited

def classify (n : PrFacts) : Reason :=
  if n.draft then .draft
  else if n.mergeable = .conflicting ∨ n.state = .dirty then .conflicting
  else if n.mergeable = .mergeable ∧ (n.state = .clean ∨ n.state = .hasHooks) then .mergeable
  else if n.checks = .failure ∨ n.checks = .error then .ciFailed
  else if n.responded.any (fun r => !r.approved) then .reRequest
  else if n.checks = .pending ∨ n.checks = .expected then .waitingCi
  else if n.pending = 0 ∧ !(n.responded.any fun r => r.approved && r.canPush) then .needsReviewer
  else if n.state = .behind then .behind
  else if n.state = .blockedThreads then .unresolvedThreads
  else if n.pending ≠ 0 then .reviewRequested
  else .blocked

inductive Ball | readyToMerge | changesRequested | reviewRequested
  deriving DecidableEq, Repr

def ball : Reason → Ball
  | .mergeable => .readyToMerge
  | .draft | .conflicting | .ciFailed | .reRequest | .needsReviewer | .behind | .unresolvedThreads => .changesRequested
  | _ => .reviewRequested

/-- Spec A1: a draft is never mergeable nor sent to reviewers: it is always the author's turn. -/
theorem draft_authors_turn (n : PrFacts) (h : n.draft = true) : classify n = .draft ∧ ball (classify n) = .changesRequested := by
  simp [classify, h, ball]

/-- Spec A2: a PR is ready to merge exactly when it is not a draft, not conflicting, and GitHub evaluated branch
protection (CODEOWNERS and required approvals included) as satisfied. -/
theorem mergeable_iff (n : PrFacts) :
    classify n = .mergeable ↔ n.draft = false ∧ n.mergeable = .mergeable ∧ (n.state = .clean ∨ n.state = .hasHooks) := by
  obtain ⟨d, m, s, c, r, p⟩ := n
  cases d <;> cases m <;> cases s <;> simp [classify] <;> (repeat' split) <;> simp_all

/-- Spec A3: while GitHub has not cleared the PR, any review that is not an approval (changes requested, comment,
an approval that does not count) is the author's to answer before anything else waits on reviewers. -/
theorem unanswered_review_authors_turn (n : PrFacts) (hd : n.draft = false) (hm : classify n ≠ .mergeable)
    (hc : ¬(n.mergeable = .conflicting ∨ n.state = .dirty)) (hci : ¬(n.checks = .failure ∨ n.checks = .error))
    (hr : n.responded.any (fun r => !r.approved) = true) : classify n = .reRequest := by
  have : ¬(n.mergeable = .mergeable ∧ (n.state = .clean ∨ n.state = .hasHooks)) := fun h =>
    hm ((mergeable_iff n).mpr ⟨hd, h.1, h.2⟩)
  simp [classify, hd, hc, this, hci, hr]

/-- Suppression records written by the CLI bind the head, check and execution.
Legacy SHA-only decisions remain on their original head. -/
structure Failure where
  head : String
  name : String
  execution : String
  deriving DecidableEq

def suppressed (recorded : List Failure) (current : Failure) : Bool :=
  decide (current ∈ recorded)

theorem new_failure_visible (recorded : List Failure) (current : Failure)
    (h : ∀ f ∈ recorded, f.head ≠ current.head ∨ f.name ≠ current.name ∨ f.execution ≠ current.execution) :
    suppressed recorded current = false := by
  simp only [suppressed, decide_eq_false_iff_not]
  intro mem
  simpa using h current mem

/-- Spec A4: with no outstanding request or counted approval, no earlier blocker and no
running CI, the classification is needsReviewer. Running CI is waitingCi whether or not a review is requested. This classification does not send a review request. -/
theorem needs_reviewer (n : PrFacts) (hd : n.draft = false) (hm : ¬(n.mergeable = .mergeable ∧ (n.state = .clean ∨ n.state = .hasHooks)))
    (hc : ¬(n.mergeable = .conflicting ∨ n.state = .dirty)) (hci : ¬(n.checks = .failure ∨ n.checks = .error))
    (hr : n.responded.any (fun r => !r.approved) = false) (hw : ¬(n.checks = .pending ∨ n.checks = .expected))
    (hp : n.pending = 0)
    (ha : n.responded.any (fun r => r.approved && r.canPush) = false) : classify n = .needsReviewer := by
  simp [classify, hd, hm, hc, hci, hr, hw, hp, ha]

/-- Spec A5: a stack with a draft member is never acted on (G7 with A1): every member must be mergeable. -/
theorem draft_member_holds_stack (f : Gate.StackFacts) (ms : List PrFacts) (n : PrFacts) (hn : n ∈ ms)
    (hd : n.draft = true) (hf : f.members = ms.map fun m => if classify m = .mergeable then .go else .wait) :
    Gate.stackDecision f ≠ .stack := by
  intro h
  have := ((Gate.stack_iff f).mp h).2.2.2.2.2
  rw [hf] at this
  have := this _ (List.mem_map.mpr ⟨n, hn, rfl⟩)
  simp [classify, hd] at this

/-! ## The chain (`stackOf`) -/

structure Node where
  id : Nat
  base : Option String
  head : Option String
  deriving DecidableEq, Repr

/-- `b.base = a.head` for each consecutive pair: each PR is stacked on the one before it. -/
def linked : List Node → Prop
  | a :: b :: l => b.base = a.head ∧ linked (b :: l)
  | _ => True

def down (same : List Node) : Nat → Node → List Node → List Node
  | 0, _, ch => ch
  | n + 1, cur, ch =>
    match same.find? (fun r => r.head == cur.base) with
    | some b => if ch.contains b then ch else down same n b (b :: ch)
    | none => ch

def up (same : List Node) : Nat → Node → List Node → List Node
  | 0, _, ch => ch
  | n + 1, cur, ch =>
    match same.filter (fun r => r.base == cur.head) with
    | [a] => if ch.contains a then ch else up same n a (ch ++ [a])
    | _ => ch

/-- `stackOf` over one repository's PRs (`same` keeps those with a head ref); each walk takes at most |all| steps,
since every step adds a member not yet in the chain. -/
def stackOf (row : Node) (all : List Node) : List Node :=
  let same := all.filter (fun r => r.head.isSome)
  up same all.length row (down same all.length row [row])

theorem down_shape (same : List Node) (n : Nat) (cur : Node) (rest : List Node) (h : linked (cur :: rest))
    (hn : (cur :: rest).Nodup) (row : Node) (hrow : row ∈ cur :: rest) :
    ∃ c r, down same n cur (cur :: rest) = c :: r ∧ linked (c :: r) ∧ (c :: r).Nodup ∧ row ∈ c :: r ∧
      (c :: r).getLast? = (cur :: rest).getLast? := by
  induction n generalizing cur rest with
  | zero => exact ⟨cur, rest, rfl, h, hn, hrow, rfl⟩
  | succ n ih =>
    simp only [down]
    split
    · rename_i b hb
      by_cases hc : (cur :: rest).contains b = true
      · simp only [hc, if_true]; exact ⟨cur, rest, rfl, h, hn, hrow, rfl⟩
      · simp only [hc, Bool.false_eq_true, if_false]
        have hbh : b.head = cur.base := by
          have := List.find?_some hb; simpa using this
        have hl : linked (b :: cur :: rest) := ⟨hbh.symm, h⟩
        have hnb : b ∉ cur :: rest := fun m => hc (List.contains_iff_mem.mpr m)
        have hn' : (b :: cur :: rest).Nodup := List.nodup_cons.mpr ⟨hnb, hn⟩
        obtain ⟨c, r, he, hl2, hn2, hr2, hlast⟩ := ih b (cur :: rest) hl hn' (List.mem_cons_of_mem _ hrow)
        refine ⟨c, r, he, hl2, hn2, hr2, ?_⟩
        rw [hlast]; simp [List.getLast?_cons_cons]
    · exact ⟨cur, rest, rfl, h, hn, hrow, rfl⟩

theorem linked_snoc (l : List Node) (c a : Node) (h : linked l) (hl : l.getLast? = some c) (ha : a.base = c.head) :
    linked (l ++ [a]) := by
  induction l with
  | nil => simp at hl
  | cons x xs ih =>
    cases xs with
    | nil => simp at hl; subst hl; exact ⟨ha, trivial⟩
    | cons y ys =>
      obtain ⟨h1, h2⟩ := h
      exact ⟨h1, ih h2 (by simpa [List.getLast?_cons_cons] using hl)⟩

theorem up_shape (same : List Node) (n : Nat) (cur : Node) (ch : List Node) (h : linked ch) (hn : ch.Nodup)
    (hlast : ch.getLast? = some cur) (row : Node) (hrow : row ∈ ch) :
    linked (up same n cur ch) ∧ (up same n cur ch).Nodup ∧ row ∈ up same n cur ch := by
  induction n generalizing cur ch with
  | zero => exact ⟨h, hn, hrow⟩
  | succ n ih =>
    simp only [up]
    split
    · rename_i a ha
      by_cases hc : ch.contains a = true
      · simp only [hc, if_true]; exact ⟨h, hn, hrow⟩
      · simp only [hc, Bool.false_eq_true, if_false]
        have hab : a.base = cur.head := by
          have : a ∈ same.filter (fun r => r.base == cur.head) := by rw [ha]; simp
          simpa using (List.mem_filter.mp this).2
        have hna : a ∉ ch := fun m => hc (List.contains_iff_mem.mpr m)
        apply ih a (ch ++ [a]) (linked_snoc ch cur a h hlast hab)
        · exact List.pairwise_append.mpr ⟨hn, List.pairwise_singleton _ _, fun x hx y hy => by
            simp at hy; subst hy; exact fun e => hna (e ▸ hx)⟩
        · simp
        · exact List.mem_append_left _ hrow
    · exact ⟨h, hn, hrow⟩

/-- Spec K1: whatever refs GitHub shows (cycles, forks, re-targeted bases), the chain contains the PR, has no
repeated member, and each member is stacked on the one before it. -/
theorem stackOf_sound (row : Node) (all : List Node) :
    row ∈ stackOf row all ∧ (stackOf row all).Nodup ∧ linked (stackOf row all) := by
  obtain ⟨c, r, he, hl, hn, hr, hlast⟩ :=
    down_shape (all.filter fun r => r.head.isSome) all.length row [] trivial (List.pairwise_singleton _ row) row (by simp)
  have hl' : (c :: r).getLast? = some row := by rw [hlast]; simp
  have := up_shape (all.filter fun r => r.head.isSome) all.length row (c :: r) hl hn hl' row hr
  simp only [stackOf, he]
  exact ⟨this.2.2, this.2.1, this.1⟩

end Formal.Authored
