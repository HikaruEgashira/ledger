/-
PR review requests: packages/core/src/review-request.ts (isRequested, scopeOf, takenByOther, admitted).
A request is "who asked, from where, how strongly"; the source is an opaque name so any tool (GitHub, a scope poller,
a work-tool task, ...) enters through the same shape. The conformance check compares the code with these tables.
-/
namespace Formal.Review

inductive Strength | required | optional
  deriving DecidableEq, Repr

structure Request where
  source : String
  /-- `none` = direct (not a poller scope). -/
  scope : Option String
  strength : Strength
  active : Bool
  deriving DecidableEq, Repr

def isRequired : Strength → Bool
  | .required => true
  | .optional => false

/-- Some active request requires a verdict. -/
def requested : List Request → Bool
  | [] => false
  | r :: rs => (r.active && isRequired r.strength) || requested rs

/-- The first active scoped request's scope; `none` = direct. -/
def scopeOf : List Request → Option String
  | [] => none
  | r :: rs => if r.active && r.scope.isSome then r.scope else scopeOf rs

/-- What other reviewers did, abstracted to the facts the ownership rule reads. -/
structure Peers where
  reviewed : Bool
  approved : Bool
  botAuthor : Bool
  reviewRequired : Bool
  deriving DecidableEq, Repr

def takenByOther (p : Peers) : Bool := p.reviewed && !p.botAuthor && !(p.reviewRequired && p.approved)

/-- A queued PR stays in my queue when someone asked me, or no peer owns it. -/
def admitted (rs : List Request) (p : Peers) : Bool := requested rs || !takenByOther p

/-- A silent hold (no verdict written) is an acceptable end of a run only when nobody asked me. -/
def silentHoldOk (rs : List Request) : Bool := !requested rs

def rename (f : String → String) (rs : List Request) : List Request :=
  rs.map fun r => { r with source := f r.source }

theorem requested_of_mem (rs : List Request) (r : Request) (h : r ∈ rs) (ha : r.active = true)
    (hs : r.strength = .required) : requested rs = true := by
  induction rs with
  | nil => cases h
  | cons x xs ih =>
    cases h with
    | head => simp [requested, ha, hs, isRequired]
    | tail _ h' => simp [requested, ih h']

/-- Spec R1: a PR any tool actively asked me to review is never dropped because a peer reviewed it. -/
theorem required_admitted (rs : List Request) (p : Peers) (r : Request) (h : r ∈ rs) (ha : r.active = true)
    (hs : r.strength = .required) : admitted rs p = true := by
  simp [admitted, requested_of_mem rs r h ha hs]

/-- Spec R2: a requested review must end in a verdict; a silent hold fails the run. -/
theorem required_needs_verdict (rs : List Request) (r : Request) (h : r ∈ rs) (ha : r.active = true)
    (hs : r.strength = .required) : silentHoldOk rs = false := by
  simp [silentHoldOk, requested_of_mem rs r h ha hs]

/-- Spec R3 (extensibility): the source is only a name; renaming it changes neither the verdict duty nor the scope. -/
theorem source_irrelevant (f : String → String) (rs : List Request) :
    requested (rename f rs) = requested rs ∧ scopeOf (rename f rs) = scopeOf rs := by
  induction rs with
  | nil => exact ⟨rfl, rfl⟩
  | cons r rs ih =>
    simp only [rename, List.map_cons] at ih ⊢
    exact ⟨by simp [requested, ih.1], by simp [scopeOf, ih.2]⟩

/-- Spec R4: withdrawn requests and optional pickups never require a verdict. -/
theorem inactive_or_optional_not_requested (rs : List Request)
    (h : ∀ r ∈ rs, r.active = false ∨ r.strength = .optional) : requested rs = false := by
  induction rs with
  | nil => rfl
  | cons r rs ih =>
    have hr := h r (List.mem_cons_self ..)
    have hrs := ih fun x hx => h x (List.mem_cons_of_mem _ hx)
    rcases hr with hr | hr <;> simp [requested, hr, hrs, isRequired]

/-- Spec R5: a bot-authored PR is never owned by a peer (it needs a second approval). -/
theorem bot_author_not_taken (p : Peers) (h : p.botAuthor = true) : takenByOther p = false := by
  simp [takenByOther, h]

/-- Spec R6: a PR GitHub still marks REVIEW_REQUIRED after a peer approval is not owned by that peer. -/
theorem review_required_not_taken (p : Peers) (h1 : p.reviewRequired = true) (h2 : p.approved = true) :
    takenByOther p = false := by
  simp [takenByOther, h1, h2]

/-- Spec R7: with no peer review, every PR in scope stays admitted. -/
theorem unreviewed_admitted (rs : List Request) (p : Peers) (h : p.reviewed = false) : admitted rs p = true := by
  simp [admitted, takenByOther, h]

end Formal.Review
