import Formal.Stage
/-
PR review requests: packages/core/src/review-request.ts (isRequested, scopeOf, takenByOther, admitted).
A request is "who asked, from where, how strongly"; the source is an opaque name so any tool (GitHub, a scope poller,
a work-tool task, ...) enters through the same shape. The conformance check compares the code with these tables.
-/
import Formal.Stage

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

/-- A user-supplied review URL contributes one direct request for a new row or a fresh eligible request on a listed row. -/
def userIntake (supplied inOrg openPr draft listed eligible fresh : Bool) : List Request :=
  if supplied && inOrg && openPr && !draft && (!listed || (eligible && fresh)) then
    [{ source := "user", scope := none, strength := .required, active := true }]
  else []

theorem user_intake_exact (s o p d l e f : Bool) :
    requested (userIntake s o p d l e f) = (s && o && p && !d && (!l || (e && f))) ∧
    scopeOf (userIntake s o p d l e f) = none := by
  unfold userIntake
  split <;> simp_all [requested, isRequired, scopeOf]

/-- Resolve the active queue scope against the current set of owned scopes. -/
def ownedReview (rs : List Request) (owned : List String) : Bool :=
  match scopeOf rs with
  | none => false
  | some s => owned.contains s

/-- What other reviewers did, abstracted to the facts the ownership rule reads. -/
structure Peers where
  reviewed : Bool
  approved : Bool
  botAuthor : Bool
  reviewRequired : Bool
  deriving DecidableEq, Repr

def takenByOther (p : Peers) (owned : Bool := false) : Bool := !owned && p.reviewed && !p.botAuthor && !(p.reviewRequired && p.approved)

/-- A queued PR stays in my queue when configured as owned, someone asked me, or no peer owns it. -/
def admitted (rs : List Request) (p : Peers) (owned : Bool := false) : Bool := requested rs || !takenByOther p owned

theorem owned_admitted (rs : List Request) (p : Peers) : admitted rs p true = true := by
  simp [admitted, takenByOther]

theorem configured_owned_admitted (rs : List Request) (p : Peers) (owned : List String) (s : String)
    (hs : scopeOf rs = some s) (hc : s ∈ owned) : admitted rs p (ownedReview rs owned) = true := by
  simp [ownedReview, hs, hc, owned_admitted]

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

/-- What can block an approval; CI states are blockers like any other. -/
inductive Blocker | ciPending | ciFailed | conflict | behind | changesRequested | threads | finding | evidence
  deriving DecidableEq, Repr
inductive Verdict | approve | requestChanges
  deriving DecidableEq, Repr

/-- Pending checks block approval but do not themselves justify asking for changes. -/
def verdictOf (rs : List Request) (bs : List Blocker) : Option Verdict :=
  if bs = [] then some .approve
  else if requested rs && bs.any (· != .ciPending) then some .requestChanges else none

/-- Spec RQ18: a pending-only review stays open for a later verdict. -/
theorem pending_only_waits (rs : List Request) (bs : List Blocker) (hne : bs ≠ [])
    (hp : ∀ b ∈ bs, b = .ciPending) : verdictOf rs bs = none := by
  have h : bs.any (· != .ciPending) = false := by
    simpa [List.any_eq_false] using hp
  simp [verdictOf, hne, h]

/-- Spec RQ19: failed CI on a requested review is a change request, never a silent wait. -/
theorem ci_failed_requests_changes (rs : List Request) (bs : List Blocker) (h : requested rs = true)
    (hc : Blocker.ciFailed ∈ bs) : verdictOf rs bs = some .requestChanges := by
  have : bs ≠ [] := by rintro rfl; cases hc
  have hf : bs.any (· != .ciPending) = true :=
    List.any_eq_true.mpr ⟨.ciFailed, hc, by decide⟩
  simp [verdictOf, this, h, hf]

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

/-- Spec RQ11: outside owned scopes a PR leaves my queue exactly when nobody asked me, a peer reviewed it, it is not bot-authored, and
GitHub does not still want a second approval. -/
theorem admitted_false_iff (rs : List Request) (p : Peers) :
    admitted rs p = false ↔ requested rs = false ∧ p.reviewed = true ∧ p.botAuthor = false ∧
      ¬(p.reviewRequired = true ∧ p.approved = true) := by
  obtain ⟨a, b, c, d⟩ := p
  cases h : requested rs <;> cases a <;> cases b <;> cases c <;> cases d <;> simp [admitted, takenByOther, *]

/-! ## Peers from GitHub reviews (`peers` in core). -/

/-- Who left a review, as `peers` classifies the login. -/
inductive Who | unknown | author | self | bot | human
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

/-! ## Login classification (`isBotLogin`, `whoOf` in core). -/

def REVIEW_BOTS : List String :=
  ["coderabbitai", "claude", "copilot-pull-request-reviewer", "github-actions", "devin-ai-integration"]

/-- `REVIEW_BOTS.has(lower) || /\[bot\]$|^app\//i`. -/
def isBotLogin (l : String) : Bool :=
  let x := Formal.lower l
  REVIEW_BOTS.contains x || x.endsWith "[bot]" || x.startsWith "app/"

/-- `selves` holds case-folded logins (config `exclude_authors`). -/
def whoOf (login author : String) (selves : List String) : Who :=
  if login = "" then .unknown
  else if login = author then .author
  else if selves.contains (Formal.lower login) then .self
  else if isBotLogin login then .bot
  else .human

/-- Spec RQ16: a review counts as another human's exactly when its login is non-empty, not the author's, not one of
mine (case-folded), and not a bot's. -/
theorem whoOf_human_iff (l a : String) (S : List String) :
    whoOf l a S = .human ↔ l ≠ "" ∧ l ≠ a ∧ S.contains (Formal.lower l) = false ∧ isBotLogin l = false := by
  unfold whoOf
  by_cases h1 : l = "" <;> by_cases h2 : l = a <;> cases h3 : S.contains (Formal.lower l) <;>
    cases h4 : isBotLogin l <;> simp [h1, h2, h3, h4] <;> split <;> simp

def peersOfLogins (author : String) (selves : List String) (reviewRequired : Bool)
    (rv : List (String × State)) : Peers :=
  peersOf (isBotLogin author) reviewRequired (rv.map fun x => (whoOf x.1 author selves, x.2))

/-- Spec RQ17: my own reviews (any case of a login in `exclude_authors`), the author's, and bots' never make a peer
own the PR. -/
theorem non_human_logins_never_take (a : String) (S : List String) (q : Bool) (rv : List (String × State))
    (h : ∀ x ∈ rv, x.1 = "" ∨ x.1 = a ∨ S.contains (Formal.lower x.1) = true ∨ isBotLogin x.1 = true) :
    takenByOther (peersOfLogins a S q rv) = false := by
  apply non_human_reviews_never_take
  intro y hy
  obtain ⟨x, hx, rfl⟩ := List.mem_map.mp hy
  intro hh
  have := (whoOf_human_iff _ _ _).mp hh
  rcases h x hx with e | e | e | e <;> simp_all

/-! ## Repository globs (`repoExcluder`): `*` matches inside one path segment, ASCII case-insensitive. -/

def globC (p s : List Char) : Bool :=
  match p, s with
  | [], [] => true
  | [], _ :: _ => false
  | '*' :: p', s => globC p' s || (match s with
      | c :: s' => c != '/' && globC ('*' :: p') s'
      | [] => false)
  | c :: p', d :: s' => c.toLower == d.toLower && globC p' s'
  | _ :: _, [] => false
termination_by (p.length, s.length)

def glob (p repo : String) : Bool := globC p.data repo.data

/-- Spec SC1: a star never crosses a path separator: `*` matches exactly the strings without `/`. -/
theorem star_iff (s : List Char) : globC ['*'] s = true ↔ '/' ∉ s := by
  induction s with
  | nil => simp [globC]
  | cons c s ih =>
    simp only [globC, Bool.or_eq_true, Bool.and_eq_true, bne_iff_ne, ne_eq, ih, List.mem_cons, not_or]
    cases s <;> simp [globC, eq_comm]

/-! ## Scope exclusion (`scopeExcluded`). -/

structure ScopeFacts where
  known : Bool
  direct : Bool
  anyScopes : Bool
  repoExcluded : Bool
  restricted : Bool
  allowed : Bool
  tooOld : Bool
  deriving DecidableEq, Repr

def scopeExcluded (f : ScopeFacts) : Bool :=
  if !f.known then !f.direct && f.anyScopes else f.repoExcluded || (f.restricted && !f.allowed) || f.tooOld

/-- Spec SC2: a direct row (asked by any tool) is never dropped by scope config. -/
theorem direct_kept (f : ScopeFacts) (hk : f.known = false) (hd : f.direct = true) : scopeExcluded f = false := by
  simp [scopeExcluded, hk, hd]

/-- Spec SC3: a scope removed from config drops its rows exactly when any scope is still configured. -/
theorem removed_scope (f : ScopeFacts) (hk : f.known = false) (hd : f.direct = false) :
    scopeExcluded f = f.anyScopes := by
  simp [scopeExcluded, hk, hd]

/-- Spec SC4: a configured scope drops a row exactly for an excluded repo, a repo outside its list, or age. -/
theorem known_scope_iff (f : ScopeFacts) (hk : f.known = true) :
    scopeExcluded f = true ↔ f.repoExcluded = true ∨ (f.restricted = true ∧ f.allowed = false) ∨ f.tooOld = true := by
  obtain ⟨k, d, a, r, re, al, t⟩ := f; subst hk
  cases r <;> cases re <;> cases al <;> cases t <;> simp [scopeExcluded]

/-- `requestedExcluded`: a requested PR is kept whatever its scope config says. -/
def requestedExcluded (requested scopeExcluded : Bool) : Bool := !requested && scopeExcluded

/-- Spec SC5: a PR any tool actively asked me to review is never dropped by scope config, even when a poller also
picked it up under a scope that excludes its repository. -/
theorem requested_not_excluded (rs : List Request) (f : ScopeFacts) (h : requested rs = true) :
    requestedExcluded (requested rs) (scopeExcluded f) = false := by
  simp [requestedExcluded, h]

/-- Ledger statuses as a new request sees them. -/
inductive RowStatus | queued | approved | changesRequested | humanRequired | merged | closed | other
  deriving DecidableEq, Repr

/-- `reopenOnRequest`: a request after my verdict reopens the row; merged and closed rows stay. -/
def reopenOnRequest : RowStatus → RowStatus
  | .approved | .changesRequested | .humanRequired => .queued
  | s => s

/-- Spec RQ20: when the author re-requests me after my verdict (yellow again), the row is owed a review again. -/
theorem rerequest_reopens (s : RowStatus) (h : s = .approved ∨ s = .changesRequested ∨ s = .humanRequired) :
    reopenOnRequest s = .queued := by
  rcases h with rfl | rfl | rfl <;> rfl

/-- Spec RQ21: a re-request never reopens a merged or closed PR. -/
theorem rerequest_keeps_finished (s : RowStatus) (h : s = .merged ∨ s = .closed) : reopenOnRequest s = s := by
  rcases h with rfl | rfl <;> rfl
/-- `revivable` after another worker succeeded: an unrequested clean exit is a settled hold, a requested one is not. -/
def revivable (exhausted peerOk clean requested : Bool) (revivals maxRevivals : Nat) : Bool :=
  exhausted && !peerOk && (!clean || requested) && decide (revivals < maxRevivals)

/-- Spec RQ22: a requested review that exhausted on clean exits without a verdict (e.g. auth locked) is retried once the
host recovers, within the revival budget; it is never abandoned as if it were a hold. -/
theorem requested_exhausted_revives (clean : Bool) (n m : Nat) (h : n < m) :
    revivable true false clean true n m = true := by
  cases clean <;> simp [revivable, h]

/-- `blockingChecks` failures for any host-configured predicate `gated` (which checks pass only after an approval):
gated checks are dropped before failures are read. A check is a name with whether it failed. -/
def ciFailures {α : Type} (gated : α → Bool) (cs : List (α × Bool)) : List (α × Bool) :=
  (cs.filter fun c => !gated c.1).filter (·.2)

/-- Spec RQ23: whatever the host configures as approval-gated, a check is a CI failure to fix exactly when it is listed,
failed, and not gated; so no configured check ever blocks a verdict, and every other failure still does. -/
theorem ciFailures_iff {α : Type} (gated : α → Bool) (cs : List (α × Bool)) (c : α × Bool) :
    c ∈ ciFailures gated cs ↔ c ∈ cs ∧ c.2 = true ∧ gated c.1 = false := by
  simp [ciFailures, and_assoc, and_comm, and_left_comm]

theorem approval_gated_never_fails {α : Type} (gated : α → Bool) (cs : List (α × Bool)) (c : α × Bool)
    (h : gated c.1 = true) : c ∉ ciFailures gated cs := by
  simp [ciFailures_iff, h]

/-! ## Review targets (`targetKind`). -/

inductive Status | candidate | queued | approvalPending | other
  deriving DecidableEq, Repr, Inhabited
inductive Verification | none | pending | rejected | unknown | landed
  deriving DecidableEq, Repr, Inhabited

structure TargetFacts where
  status : Status
  excluded : Bool
  draft : Bool
  admitted : Bool
  approvedSame : Bool
  evidence : Bool
  verification : Verification
  /-- An agent judged, from the context, that this PR is mine to review (`relevance.verdict = relevant`). -/
  relevant : Bool
  deriving DecidableEq, Repr

inductive Kind | triage | review | verify
  deriving DecidableEq, Repr

def landed : Verification → Bool
  | .rejected | .unknown => false
  | _ => true

/-- The current head is already approved with evidence that landed and is not awaiting verification. -/
def settled (f : TargetFacts) : Bool :=
  f.approvedSame && landed f.verification && f.evidence && f.verification != .pending

def targetKind (f : TargetFacts) : Option Kind :=
  if f.excluded || f.draft then none
  else match f.status with
    | .candidate => some .triage
    | .queued => if !f.relevant then some .triage else if !f.admitted then none else if settled f then none else some .review
    | .approvalPending => if f.verification = .pending then some .verify else none
    | .other => none

/-- Spec T1: a draft is never reviewed nor verified; it re-enters with the same decision once marked ready. -/
theorem draft_never_target (f : TargetFacts) (h : f.draft = true) : targetKind f = none := by
  simp [targetKind, h]

theorem ready_same_as_nondraft (f : TargetFacts) :
    targetKind { f with draft := false } = (if f.excluded then none else targetKind { f with draft := false, excluded := false }) := by
  cases h : f.excluded <;> simp [targetKind, h]

/-- Spec T2: review happens exactly for a queued, in-scope, ready, admitted PR whose head is not already settled. -/
theorem review_iff (f : TargetFacts) :
    targetKind f = some .review ↔ f.status = .queued ∧ f.excluded = false ∧ f.draft = false ∧
      f.relevant = true ∧ f.admitted = true ∧ settled f = false := by
  obtain ⟨st, e, d, a, ap, ev, v, r⟩ := f
  cases st <;> cases e <;> cases d <;> cases a <;> cases r <;> simp [targetKind] <;> (try split) <;> simp_all

/-- Spec T0: nothing is reviewed until an agent judged it relevant; mechanical intake (poller, request, scope) only ever yields triage. -/
theorem review_needs_relevance (f : TargetFacts) (h : targetKind f = some .review) : f.relevant = true :=
  ((review_iff f).1 h).2.2.2.1

/-- Spec T0': an unjudged candidate or queued row in scope is handed to an agent to judge, never reviewed directly. -/
theorem unjudged_triaged (f : TargetFacts) (he : f.excluded = false) (hd : f.draft = false)
    (hs : f.status = .candidate ∨ (f.status = .queued ∧ f.relevant = false)) : targetKind f = some .triage := by
  rcases hs with h | ⟨h, hr⟩
  · simp [targetKind, he, hd, h]
  · simp [targetKind, he, hd, h, hr]

/-- Spec T3: verification happens exactly for an in-scope, ready row whose approval is pending verification. -/
theorem verify_iff (f : TargetFacts) :
    targetKind f = some .verify ↔ f.status = .approvalPending ∧ f.excluded = false ∧ f.draft = false ∧
      f.verification = .pending := by
  obtain ⟨st, e, d, a, ap, ev, v, r⟩ := f
  cases st <;> cases e <;> cases d <;> cases a <;> simp [targetKind] <;> (try split) <;> simp_all

/-- Spec T4: an approval write that was rejected or whose outcome is unknown never suppresses the review. -/
theorem unlanded_reviewed (f : TargetFacts) (hv : f.verification = .rejected ∨ f.verification = .unknown) :
    settled f = false := by
  rcases hv with h | h <;> simp [settled, h, landed]

/-- Spec T5: a queued, in-scope, ready PR that any tool asked me to review and an agent judged relevant is reviewed unless its head is settled,
whatever peers did (RQ1 at the queue). -/
theorem requested_reviewed (rs : List Request) (p : Peers) (f : TargetFacts) (hq : f.status = .queued)
    (he : f.excluded = false) (hd : f.draft = false) (ha : f.admitted = admitted rs p) (hr : requested rs = true)
    (hj : f.relevant = true) (hs : settled f = false) : targetKind f = some .review := by
  rw [review_iff]; exact ⟨hq, he, hd, hj, by simp [ha, admitted, hr], hs⟩

/-- Absent generations are zero. A decision binds a request, both refs and the evidence digest. -/
def currentDecision (generation decisionGeneration : Nat) (sameHead sameBase sameEvidence : Bool) : Bool :=
  generation == decisionGeneration && sameHead && sameBase && sameEvidence

theorem old_decision_invalid (n : Nat) (head base evidence : Bool) :
    currentDecision (n + 1) n head base evidence = false := by
  simp [currentDecision]

/-- Each input is a verified verdict or a terminal PR. Missing and unresolved rows are false. -/
def taskSettled (pendingIntake : Bool) (results : List Bool) : Bool :=
  !pendingIntake && !results.isEmpty && results.all id

/-- Spec RQ24: every linked PR must have settled before returning the task. -/
theorem task_settled_iff (pendingIntake : Bool) (results : List Bool) :
    taskSettled pendingIntake results = true ↔
      pendingIntake = false ∧ results ≠ [] ∧ ∀ b ∈ results, b = true := by
  cases results <;> simp [taskSettled, List.all_eq_true]

inductive Withdrawal | terminal | confirmed | rejected | unknown
  deriving DecidableEq

def reconcileWithdrawal (isOpen exact dismissed standing : Bool) : Withdrawal :=
  if !isOpen then .terminal else if !exact then .unknown else if dismissed then .confirmed
  else if standing then .rejected else .unknown

theorem withdrawal_unknown_unless_exact (d s : Bool) :
    reconcileWithdrawal true false d s = .unknown := by rfl

theorem withdrawal_standing_rejected :
    reconcileWithdrawal true true false true = .rejected := by rfl

/-- A posted approval cannot suppress rereading invalidated evidence or permit a merge. -/
def needsApprovalRead (localApproval currentEvidence : Bool) : Bool :=
  localApproval && !currentEvidence

def mergeVerified (localApproval currentEvidence sameActivity changesRequested : Bool) : Bool :=
  localApproval && currentEvidence && sameActivity && !changesRequested

theorem invalidated_approval (sameActivity changesRequested : Bool) :
    needsApprovalRead true false = true ∧ mergeVerified true false sameActivity changesRequested = false := by
  simp [needsApprovalRead, mergeVerified]

theorem fresh_before_merge (a e u c : Bool) (h : mergeVerified a e u c = true) :
    e = true ∧ u = true ∧ c = false := by
  simp [mergeVerified] at h
  exact ⟨h.1.1.2, h.1.2, h.2⟩

/-- Only a definitive failure starts recovery. A superseded attempt leaves no final receipt. -/
inductive ReleaseOutcome | succeeded | failed | cancelled | skipped
def finalRelease : ReleaseOutcome → Option Bool
  | .succeeded => some true
  | .failed => some false
  | .cancelled | .skipped => none

theorem superseded_release : finalRelease .cancelled = none ∧ finalRelease .skipped = none := by decide

end Formal.Review
