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

/-- Spec RQ1: a PR any tool actively asked me to review is never dropped because a peer reviewed it. -/
theorem required_admitted (rs : List Request) (p : Peers) (r : Request) (h : r ∈ rs) (ha : r.active = true)
    (hs : r.strength = .required) : admitted rs p = true := by
  simp [admitted, requested_of_mem rs r h ha hs]

/-- Spec RQ2: a requested review must end in a verdict; a silent hold fails the run. -/
theorem required_needs_verdict (rs : List Request) (r : Request) (h : r ∈ rs) (ha : r.active = true)
    (hs : r.strength = .required) : silentHoldOk rs = false := by
  simp [silentHoldOk, requested_of_mem rs r h ha hs]

/-- Spec RQ3 (extensibility): the source is only a name; renaming it changes neither the verdict duty nor the scope. -/
theorem source_irrelevant (f : String → String) (rs : List Request) :
    requested (rename f rs) = requested rs ∧ scopeOf (rename f rs) = scopeOf rs := by
  induction rs with
  | nil => exact ⟨rfl, rfl⟩
  | cons r rs ih =>
    simp only [rename, List.map_cons] at ih ⊢
    exact ⟨by simp [requested, ih.1], by simp [scopeOf, ih.2]⟩

/-- Spec RQ4: withdrawn requests and optional pickups never require a verdict. -/
theorem inactive_or_optional_not_requested (rs : List Request)
    (h : ∀ r ∈ rs, r.active = false ∨ r.strength = .optional) : requested rs = false := by
  induction rs with
  | nil => rfl
  | cons r rs ih =>
    have hr := h r (List.mem_cons_self ..)
    have hrs := ih fun x hx => h x (List.mem_cons_of_mem _ hx)
    rcases hr with hr | hr <;> simp [requested, hr, hrs, isRequired]

/-- Spec RQ5: a bot-authored PR is never owned by a peer (it needs a second approval). -/
theorem bot_author_not_taken (p : Peers) (h : p.botAuthor = true) : takenByOther p = false := by
  simp [takenByOther, h]

/-- Spec RQ6: a PR GitHub still marks REVIEW_REQUIRED after a peer approval is not owned by that peer. -/
theorem review_required_not_taken (p : Peers) (h1 : p.reviewRequired = true) (h2 : p.approved = true) :
    takenByOther p = false := by
  simp [takenByOther, h1, h2]

/-- Spec RQ7: with no peer review, every PR in scope stays admitted. -/
theorem unreviewed_admitted (rs : List Request) (p : Peers) (h : p.reviewed = false) : admitted rs p = true := by
  simp [admitted, takenByOther, h]

/-! ## Full characterizations: each function is equal to its spec, not only bounded by it. -/

theorem requested_append (a b : List Request) : requested (a ++ b) = (requested a || requested b) := by
  induction a with
  | nil => simp [requested]
  | cons x xs ih => simp [requested, ih, Bool.or_assoc]

/-- Spec RQ8: `requested` is exactly "some request is active and required". -/
theorem requested_iff (rs : List Request) :
    requested rs = true ↔ ∃ r ∈ rs, r.active = true ∧ r.strength = .required := by
  induction rs with
  | nil => simp [requested]
  | cons x xs ih => cases hs : x.strength <;> simp [requested, isRequired, ih, hs]

/-- Spec RQ9: the scope is direct exactly when no active request carries a scope. -/
theorem scopeOf_none_iff (rs : List Request) :
    scopeOf rs = none ↔ ∀ r ∈ rs, r.active = true → r.scope = none := by
  induction rs with
  | nil => simp [scopeOf]
  | cons x xs ih =>
    by_cases h : x.active = true ∧ x.scope.isSome = true
    · obtain ⟨ha, hs⟩ := h
      simp only [scopeOf, ha, hs, Bool.and_self, if_true]
      constructor
      · intro hn; simp [hn] at hs
      · intro hall; exact hall x (List.mem_cons_self ..) ha
    · have hx : (x.active && x.scope.isSome) = false := by
        cases ha : x.active <;> cases hs : x.scope.isSome <;> simp_all
      simp only [scopeOf, hx, Bool.false_eq_true, if_false, ih, List.mem_cons, forall_eq_or_imp]
      constructor
      · intro hall; refine ⟨fun ha => ?_, hall⟩
        cases hs : x.scope with
        | none => rfl
        | some _ => simp_all
      · exact fun h => h.2

/-- Spec RQ10: a non-direct scope always comes from an active request carrying it. -/
theorem scopeOf_some_mem (rs : List Request) (s : String) (h : scopeOf rs = some s) :
    ∃ r ∈ rs, r.active = true ∧ r.scope = some s := by
  induction rs with
  | nil => simp [scopeOf] at h
  | cons x xs ih =>
    by_cases hx : (x.active && x.scope.isSome) = true
    · simp only [scopeOf, hx, if_true] at h
      exact ⟨x, List.mem_cons_self .., (Bool.and_eq_true _ _ ▸ hx).1, h⟩
    · simp only [scopeOf, hx, Bool.false_eq_true, if_false] at h
      obtain ⟨r, hr, hra⟩ := ih h
      exact ⟨r, List.mem_cons_of_mem _ hr, hra⟩

/-- Spec RQ11: a PR leaves my queue exactly when nobody asked me, a peer reviewed it, it is not bot-authored, and
GitHub does not still want a second approval. -/
theorem admitted_false_iff (rs : List Request) (p : Peers) :
    admitted rs p = false ↔ requested rs = false ∧ p.reviewed = true ∧ p.botAuthor = false ∧
      ¬(p.reviewRequired = true ∧ p.approved = true) := by
  obtain ⟨a, b, c, d⟩ := p
  cases h : requested rs <;> cases a <;> cases b <;> cases c <;> cases d <;> simp [admitted, takenByOther, *]

/-! ## Peers from GitHub reviews (`peers` in core). -/

/-- Who left a review, as `peers` classifies the login. -/
inductive Who | author | self | bot | human
  deriving DecidableEq, Repr
inductive State | approved | changesRequested | commented | dismissed | pending
  deriving DecidableEq, Repr

def counts : Who × State → Bool
  | (.human, .approved) | (.human, .changesRequested) | (.human, .commented) => true
  | _ => false

def approves : Who × State → Bool
  | (.human, .approved) => true
  | _ => false

def peersOf (botAuthor reviewRequired : Bool) (reviews : List (Who × State)) : Peers :=
  { reviewed := reviews.any counts, approved := reviews.any approves, botAuthor, reviewRequired }

/-- Spec RQ12: only another human's approval, change request or comment makes a PR reviewed by a peer; the author,
me, bots, dismissed and pending reviews never do. -/
theorem peers_reviewed_iff (b q : Bool) (rv : List (Who × State)) :
    (peersOf b q rv).reviewed = true ↔
      ∃ s, (Who.human, s) ∈ rv ∧ (s = .approved ∨ s = .changesRequested ∨ s = .commented) := by
  simp only [peersOf, List.any_eq_true]
  constructor
  · rintro ⟨⟨w, s⟩, hm, hc⟩
    cases w <;> cases s <;> simp [counts] at hc <;> exact ⟨_, hm, by simp⟩
  · rintro ⟨s, hm, hs⟩
    exact ⟨_, hm, by rcases hs with rfl | rfl | rfl <;> rfl⟩

/-- Spec RQ13: an approval only by the author, me or a bot never counts as a peer owning the PR. -/
theorem non_human_reviews_never_take (b q : Bool) (rv : List (Who × State)) (h : ∀ x ∈ rv, x.1 ≠ .human) :
    takenByOther (peersOf b q rv) = false := by
  have : rv.any counts = false := by
    simp only [List.any_eq_false]
    intro ⟨w, s⟩ hm; have := h _ hm; cases w <;> simp_all [counts]
  simp [takenByOther, peersOf, this]

/-! ## Legacy row fields (`reviewRequests` in core) and the silent-hold settle rule (`holdSettles`). -/

inductive Intake | poller (scope : Option String) | legacyTeam | other
  deriving DecidableEq, Repr, Inhabited

structure Row where
  intake : Intake
  /-- `review_request.active`; `none` = no field. -/
  gh : Option Bool
  /-- `ask` present. -/
  ask : Bool
  /-- generic `review_requests`. -/
  extra : List Request
  deriving DecidableEq, Repr

def intakeReqs : Intake → List Request
  | .poller (some s) => [{ source := "review-poller", scope := some s, strength := .optional, active := true }]
  | .poller none => []
  | .legacyTeam => [{ source := "review-poller", scope := some "ai-driven-dev", strength := .optional, active := true }]
  | .other => []

def requestsOf (r : Row) : List Request :=
  intakeReqs r.intake ++
  (match r.gh with
   | some a => [{ source := "github", scope := none, strength := .required, active := a }]
   | none => []) ++
  (if r.ask then [{ source := "task", scope := none, strength := .required, active := true }] else []) ++
  r.extra

/-- Spec RQ14: a row requires a verdict exactly when GitHub's request is active, a task asked, or another tool's
active required request is listed; a poller pickup never does. -/
theorem row_requested_iff (r : Row) :
    requested (requestsOf r) = (r.gh == some true || r.ask || requested r.extra) := by
  obtain ⟨i, g, a, e⟩ := r
  have hi : requested (intakeReqs i) = false := by
    cases i with
    | poller s => cases s <;> rfl
    | legacyTeam => rfl
    | other => rfl
  simp only [requestsOf, requested_append, hi, Bool.false_or]
  cases g with
  | none => cases a <;> simp [requested, isRequired]
  | some x => cases x <;> cases a <;> simp [requested, isRequired]

/-- A finished run settles (is done) only when it exited cleanly and owes no verdict. -/
def holdSettles (owesVerdict clean : Bool) : Bool := clean && !owesVerdict

/-- Spec RQ15: a run on a PR I owe a verdict never settles as done while the PR is still queued; it is retried. -/
theorem owed_never_settles (clean : Bool) : holdSettles true clean = false := by
  cases clean <;> rfl

end Formal.Review
