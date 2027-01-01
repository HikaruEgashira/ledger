/-
When a waiting job may start: packages/core/src/start.ts `startHold`, `hostHold`, `runsEscalated`, `unchangedHold`,
`revivable` and `pickStarts`. Every reason is one time until which it holds; `none` is a hold no time ends.
-/
namespace Formal.Start

inductive Hold
  | backoff | deliveryBacklog | denyList | preflight | providerPause | ciPending | burstCap | debounce | unchanged
  deriving DecidableEq, Repr
def HOLDS : List Hold :=
  [.backoff, .deliveryBacklog, .denyList, .preflight, .providerPause, .ciPending, .burstCap, .debounce, .unchanged]
def Hold.name : Hold → String
  | .backoff => "backoff" | .deliveryBacklog => "delivery_backlog" | .denyList => "deny_list" | .preflight => "preflight"
  | .providerPause => "provider_pause" | .ciPending => "ci_pending" | .burstCap => "burst_cap" | .debounce => "debounce"
  | .unchanged => "unchanged"

inductive HostHold | notReady | hostPaused | githubBudget
  deriving DecidableEq, Repr
def HOST_HOLDS : List HostHold := [.notReady, .hostPaused, .githubBudget]
def HostHold.name : HostHold → String
  | .notReady => "not_ready" | .hostPaused => "host_paused" | .githubBudget => "github_budget"

/-- Epoch ms until which a reason holds; 0 = it does not apply, none = no time ends it (`Infinity`). -/
abbrev Until := Option Nat
def active (now : Nat) : Until → Bool
  | none => true
  | some u => decide (now < u)

structure Facts where
  untl : Hold → Until
  nudge : Bool
  trigger : Bool

def skipped (f : Facts) : Hold → Bool
  | .ciPending => f.nudge
  | .burstCap | .debounce | .unchanged => f.nudge || f.trigger
  | _ => false

def holds (f : Facts) (now : Nat) (h : Hold) : Bool := active now (f.untl h) && !skipped f h
def startHold (f : Facts) (now : Nat) : Option Hold := HOLDS.find? (holds f now)
def hostHold (u : HostHold → Until) (now : Nat) : Option HostHold := HOST_HOLDS.find? fun h => active now (u h)

theorem holds_complete (h : Hold) : h ∈ HOLDS := by cases h <;> decide
theorem host_holds_complete (h : HostHold) : h ∈ HOST_HOLDS := by cases h <;> decide

/-- Spec ST1: a job is free to start exactly when no reason holds; no reason is left out of the decision. -/
theorem start_iff (f : Facts) (now : Nat) : startHold f now = none ↔ ∀ h, holds f now h = false := by
  simp only [startHold, List.find?_eq_none]
  exact ⟨fun H h => by simpa using H h (holds_complete h), fun H h _ => by simp [H h]⟩

theorem host_iff (u : HostHold → Until) (now : Nat) : hostHold u now = none ↔ ∀ h, active now (u h) = false := by
  simp only [hostHold, List.find?_eq_none]
  exact ⟨fun H h => by simpa using H h (host_holds_complete h), fun H h _ => by simp [H h]⟩

/-- Spec ST2: when every reason that applies ends by `d`, the job is free from `d` on. -/
theorem start_bounded (f : Facts) (d : Nat) (hb : ∀ h, skipped f h = false → ∃ u, f.untl h = some u ∧ u ≤ d)
    (now : Nat) (hn : d ≤ now) : startHold f now = none := by
  rw [start_iff]
  intro h
  cases hs : skipped f h with
  | true => simp [holds, hs]
  | false =>
    obtain ⟨u, hu, hd⟩ := hb h hs
    simp [holds, hu, active]
    omega

/-- Spec ST3: someone waiting (a human event since the last start) lifts every run brake but a running CI. -/
theorem trigger_lifts (f : Facts) (now : Nat) (ht : f.trigger = true) (h : Hold)
    (hh : startHold f now = some h) : h ≠ .burstCap ∧ h ≠ .debounce ∧ h ≠ .unchanged := by
  have := List.find?_some hh
  refine ⟨?_, ?_, ?_⟩ <;> (intro he; subst he; simp [holds, skipped, ht] at this)

/-! ### Which runner takes the start -/

structure Route where
  configured : Bool
  handedOff : Bool
  last : Bool
  sameRunner : Bool
  limited : Bool
  deriving DecidableEq, Repr

def runsEscalated (r : Route) : Bool := r.configured && (r.handedOff || (r.last && (r.sameRunner || !r.limited)))

/-- Whether the chosen runner's provider is at its usage limit, given the own runner's. -/
def chosenLimited (r : Route) (ownLimited : Bool) : Bool := if runsEscalated r then r.limited else ownLimited

/-- Spec ST4: a job no worker handed off never waits for a usage limit while its own runner has quota. -/
theorem limit_never_blocks (r : Route) (own : Bool) (hh : r.handedOff = false) (ho : own = false)
    (hs : r.sameRunner = true → r.limited = own) : chosenLimited r own = false := by
  obtain ⟨c, h, l, s, m⟩ := r
  revert hh ho hs; cases c <;> cases h <;> cases l <;> cases s <;> cases m <;> cases own <;> decide

/-- A hand-off still goes to the escalate runner, so the stronger runner decides what was handed to it. -/
theorem handoff_escalates (r : Route) (hc : r.configured = true) (hh : r.handedOff = true) : runsEscalated r = true := by
  simp [runsEscalated, hc, hh]

/-- Gap: a hand-off waits out the usage limit even while the own runner has quota. -/
theorem gap_handoff_waits : ∃ r : Route, r.handedOff = true ∧ r.limited = true ∧ chosenLimited r false = true :=
  ⟨⟨true, true, false, false, true⟩, by decide⟩

/-! ### The run brakes are bounded -/

def UNCHANGED_CAP : Nat := 16
def unchangedHold (ms streak : Nat) : Nat := ms * min UNCHANGED_CAP (2 ^ (streak - 1))
theorem unchanged_bounded (ms streak : Nat) : unchangedHold ms streak ≤ ms * UNCHANGED_CAP :=
  Nat.mul_le_mul_left _ (Nat.min_le_left _ _)

structure Policy where
  backoff : Nat
  pending : Nat
  burst : Nat
  debounce : Nat
  unchanged : Nat

def Policy.bound (p : Policy) : Nat :=
  max p.backoff (max p.pending (max p.burst (max p.debounce (p.unchanged * UNCHANGED_CAP))))

/-- Spec ST5: an owed review whose runner is usable (it can be denied tools, is logged in and not paused) starts
within the longest brake of the policy after the last thing that set one (`t0`: its queueing, last start or exit). -/
theorem owed_review_starts (f : Facts) (p : Policy) (t0 streak now : Nat)
    (h1 : f.untl .deliveryBacklog = some 0) (h2 : f.untl .denyList = some 0) (h3 : f.untl .preflight = some 0)
    (h4 : f.untl .providerPause = some 0)
    (b1 : ∃ u, f.untl .backoff = some u ∧ u ≤ t0 + p.backoff)
    (b2 : ∃ u, f.untl .ciPending = some u ∧ u ≤ t0 + p.pending)
    (b3 : ∃ u, f.untl .burstCap = some u ∧ u ≤ t0 + p.burst)
    (b4 : ∃ u, f.untl .debounce = some u ∧ u ≤ t0 + p.debounce)
    (b5 : ∃ u, f.untl .unchanged = some u ∧ u ≤ t0 + unchangedHold p.unchanged streak)
    (hn : t0 + p.bound ≤ now) : startHold f now = none := by
  have hu := unchanged_bounded p.unchanged streak
  refine start_bounded f (t0 + p.bound) ?_ now hn
  intro h _
  cases h
  case backoff => obtain ⟨u, e, l⟩ := b1; exact ⟨u, e, by simp only [Policy.bound]; omega⟩
  case deliveryBacklog => exact ⟨0, h1, Nat.zero_le _⟩
  case denyList => exact ⟨0, h2, Nat.zero_le _⟩
  case preflight => exact ⟨0, h3, Nat.zero_le _⟩
  case providerPause => exact ⟨0, h4, Nat.zero_le _⟩
  case ciPending => obtain ⟨u, e, l⟩ := b2; exact ⟨u, e, by simp only [Policy.bound]; omega⟩
  case burstCap => obtain ⟨u, e, l⟩ := b3; exact ⟨u, e, by simp only [Policy.bound]; omega⟩
  case debounce => obtain ⟨u, e, l⟩ := b4; exact ⟨u, e, by simp only [Policy.bound]; omega⟩
  case unchanged => obtain ⟨u, e, l⟩ := b5; exact ⟨u, e, by simp only [Policy.bound]; omega⟩

/-! ### Slots -/

/-- Kinds are numbered; `none` is a review, which has no cap of its own. -/
def capped (cap : Nat → Nat) : (Nat → Nat) → List (Option Nat) → List (Option Nat)
  | _, [] => []
  | n, none :: js => none :: capped cap n js
  | n, some k :: js =>
    let n' := fun x => if x = k then n x + 1 else n x
    if n' k ≤ cap k then some k :: capped cap n' js else capped cap n' js
def pickStarts (ready : List (Option Nat)) (busy cap : Nat → Nat) (slots : Nat) : List (Option Nat) :=
  (capped cap busy ready).take slots

/-- Spec ST6: a review first in line takes any free slot, whatever the other kinds are running. -/
theorem first_review_starts (js : List (Option Nat)) (busy cap : Nat → Nat) (slots : Nat) (h : 0 < slots) :
    (pickStarts (none :: js) busy cap slots).head? = some none := by
  cases slots with
  | zero => omega
  | succ n => simp [pickStarts, capped]

theorem slots_bound (js : List (Option Nat)) (busy cap : Nat → Nat) (slots : Nat) :
    (pickStarts js busy cap slots).length ≤ slots := by
  simp [pickStarts, List.length_take]; omega

/-! ### After the attempts are spent -/

def MAX_REVIVALS : Nat := 3
structure Spent where
  task : Bool
  review : Bool
  requested : Bool
  exhausted : Bool
  peerOk : Bool
  clean : Bool
  revivals : Nat
  deriving DecidableEq, Repr
def revivable (s : Spent) : Bool :=
  !s.task && s.exhausted && !s.peerOk && (!s.clean || (s.review && s.requested)) && decide (s.revivals < MAX_REVIVALS)

/-- Spec ST7: an exhausted owed review gets a fresh budget at the next success elsewhere, while revivals are left. -/
theorem owed_review_revives (s : Spent) (ht : s.task = false) (hx : s.exhausted = true) (hp : s.peerOk = false)
    (hr : s.review = true) (hq : s.requested = true) (hn : s.revivals < MAX_REVIVALS) : revivable s = true := by
  simp [revivable, ht, hx, hp, hr, hq, hn]

/-- Gap: once the revivals are spent an owed review stays exhausted until the PR or CI moves. -/
theorem gap_spent_review_stays (s : Spent) (hn : MAX_REVIVALS ≤ s.revivals) : revivable s = false := by
  have : ¬ s.revivals < MAX_REVIVALS := by omega
  simp [revivable, this]

end Formal.Start
