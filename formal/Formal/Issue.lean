import Formal.Stage
/-
Lifecycle model of one Issue run in the remote factory. Each `Event` is one indivisible step that a reviewer can
find in a host:

  triageAdmit    scripts/intake-apply-plan.ts queues a triaged request (factory:queued); Triage is not nominated while
                 factory:paused (docs/labels.md)
  triageBacklog  Triage files it as backlog / observation (factory:backlog, improvement:observation)
  triageClose    Triage closes it as not planned / duplicate
  triageAsk      Triage asks the owner (needs-info / factory:blocked / factory:held, docs/mentions.md)
  dispatch       src/invoke.ts admits an agent kind (AGENT_KINDS) — gated by providerHold and the hold labels
  refuse         provider refusal: src/reconcile.ts markRefusal, the run returns to the queue
  holdExpire     src/reconcile.ts refusalState: REFUSAL_PROBE_MS after the mark the hold becomes a probe
  deliver        the repair merges and the Issue gets done:pr-<N> (verification evidence)
  repairFail p   a failed repair attempt; src/admission.ts REPAIR_ATTEMPTS, MAX_RETIREMENTS, MAX_PROGRESS_RETIREMENTS
                 (`p` = the retirement passed more checks than the previous one, src/no-pr-ci.ts retirementProgress)
  verifyPass     the verification path closes the Issue as completed
  verifyFail     verification of a factory delivery fails: counted like a failed attempt
  ownerRejected  verification of an owner-supplied done:<sha> fails: back to the owner
  pause/unpause  a human adds / removes factory:paused
  ownerRetry     factory:retry after the attempts are spent (src/reconcile.ts MANUAL_RETRY_LIMIT)
  ownerEvidence  a local worker / the owner adds done:<sha> or done:pr-<N>
  ownerInfo      the owner answers the question (scripts/intake-apply-plan.ts owner_answer); Triage runs again
  ownerClose     a human closes the Issue
  reopen         a human reopens a closed Issue (a new run)
-/
namespace Formal.Issue

/-- src/admission.ts REPAIR_ATTEMPTS -/
def REPAIR_ATTEMPTS : Nat := 2
/-- src/admission.ts MAX_RETIREMENTS -/
def MAX_RETIREMENTS : Nat := 2
/-- src/admission.ts MAX_PROGRESS_RETIREMENTS -/
def MAX_PROGRESS_RETIREMENTS : Nat := 3
/-- src/reconcile.ts MANUAL_RETRY_LIMIT -/
def MANUAL_RETRY_LIMIT : Nat := 1
/-- src/reconcile.ts REFUSAL_PROBE_MS (fairness assumption F1 is stated against this bound) -/
def REFUSAL_PROBE_MS : Nat := 3600000

inductive Phase
  | triage | queued | running | verifying | human | backlog | done | closed
  deriving DecidableEq, Repr

structure St where
  phase : Phase
  /-- failed attempts on the current admission -/
  attempts : Nat
  /-- charged retirements (re-admissions spent) -/
  retirements : Nat
  /-- retirements exempted because the repair made progress -/
  progress : Nat
  /-- factory:retry authorizations used -/
  manual : Nat
  /-- provider refusal hold (state store PROVIDER_HOLD_KEY) -/
  providerHeld : Bool
  /-- factory:paused (or factory:held, read as paused) -/
  paused : Bool
  /-- a done:<sha> / done:pr-<N> label is present -/
  evidence : Bool
  /-- the evidence label came from the owner, not from a factory delivery -/
  byOwner : Bool
  deriving DecidableEq, Repr

def terminal (s : St) : Prop := s.phase = .done ∨ s.phase = .closed

instance (s : St) : Decidable (terminal s) := by unfold terminal; infer_instance

def St.isTerminal (s : St) : Bool := s.phase == .done || s.phase == .closed

inductive Event
  | triageAdmit | triageBacklog | triageClose | triageAsk
  | dispatch | refuse | holdExpire | deliver | repairFail (progressed : Bool)
  | verifyPass | verifyFail | ownerRejected
  | pause | unpause | ownerRetry | ownerEvidence | ownerInfo | ownerClose | reopen
  deriving DecidableEq, Repr

/-- Events that undo progress. Fairness assumption F0 says they eventually stop. -/
def Event.disruptive : Event → Bool
  | .triageAsk | .refuse | .ownerRejected | .pause | .reopen => true
  | _ => false

/-- Events that close an Issue without completing it. -/
def Event.isClose : Event → Bool
  | .triageClose | .ownerClose => true
  | _ => false

/-- Outcome of a failed attempt (scripts/terminal-issue.ts reconcileTerminal + scripts/intake-apply-plan.ts charged / backlog). -/
def fail (s : St) (progressed : Bool) : St :=
  let a := s.attempts + 1
  if a < REPAIR_ATTEMPTS then { s with phase := .queued, attempts := a, evidence := false, byOwner := false }
  else if progressed && s.progress < MAX_PROGRESS_RETIREMENTS then
    { s with phase := .triage, attempts := 0, progress := s.progress + 1, evidence := false, byOwner := false }
  else if s.retirements + 1 < MAX_RETIREMENTS then
    { s with phase := .triage, attempts := 0, retirements := s.retirements + 1, evidence := false, byOwner := false }
  else
    -- "A request retired MAX_RETIREMENTS times goes back to backlog instead of the queue" (scripts/intake-apply-plan.ts)
    { s with phase := .backlog, attempts := a, retirements := MAX_RETIREMENTS, evidence := false, byOwner := false }

/-- The transition function: `none` = the event is not enabled in `s`. -/
def apply : Event → St → Option St
  | .triageAdmit, s => if s.phase = .triage ∧ s.paused = false then some { s with phase := .queued } else none
  | .triageBacklog, s => if s.phase = .triage then some { s with phase := .backlog } else none
  | .triageClose, s => if s.phase = .triage then some { s with phase := .closed } else none
  | .triageAsk, s => if s.phase = .triage then some { s with phase := .human } else none
  | .dispatch, s =>
      if s.phase = .queued ∧ s.paused = false ∧ s.providerHeld = false then some { s with phase := .running } else none
  | .refuse, s => if s.phase = .running then some { s with phase := .queued, providerHeld := true } else none
  | .holdExpire, s => if s.providerHeld = true ∧ ¬ terminal s then some { s with providerHeld := false } else none
  | .deliver, s =>
      if s.phase = .running then some { s with phase := .verifying, evidence := true, byOwner := false } else none
  | .repairFail p, s => if s.phase = .running then some (fail s p) else none
  | .verifyPass, s => if s.phase = .verifying ∧ s.evidence = true then some { s with phase := .done } else none
  | .verifyFail, s => if s.phase = .verifying ∧ s.byOwner = false then some (fail s false) else none
  | .ownerRejected, s =>
      if s.phase = .verifying ∧ s.byOwner = true then
        some { s with phase := .human, attempts := 0, evidence := false, byOwner := false } else none
  | .pause, s => if ¬ terminal s ∧ s.paused = false then some { s with paused := true } else none
  | .unpause, s => if ¬ terminal s ∧ s.paused = true then some { s with paused := false } else none
  | .ownerRetry, s =>
      if (s.phase = .backlog ∨ s.phase = .human) ∧ s.manual < MANUAL_RETRY_LIMIT then
        some { s with phase := .queued, attempts := 0, manual := s.manual + 1 } else none
  | .ownerEvidence, s =>
      if s.phase = .backlog ∨ s.phase = .human then
        some { s with phase := .verifying, evidence := true, byOwner := true } else none
  | .ownerInfo, s => if s.phase = .human then some { s with phase := .triage } else none
  | .ownerClose, s => if ¬ terminal s then some { s with phase := .closed } else none
  | .reopen, s =>
      if terminal s then some { s with phase := .triage, attempts := 0, evidence := false, byOwner := false } else none

def Step (e : Event) (s s' : St) : Prop := apply e s = some s'

/-- Phases where the current admission still has attempts left. -/
def active (s : St) : Prop :=
  s.phase = .triage ∨ s.phase = .queued ∨ s.phase = .running ∨ s.phase = .human ∨
    (s.phase = .verifying ∧ s.byOwner = false)

/-- The state invariant: every counter stays within its bound from src/admission.ts or src/reconcile.ts. -/
structure Inv (s : St) : Prop where
  attempts_le : s.attempts ≤ REPAIR_ATTEMPTS
  retirements_le : s.retirements ≤ MAX_RETIREMENTS
  progress_le : s.progress ≤ MAX_PROGRESS_RETIREMENTS
  manual_le : s.manual ≤ MANUAL_RETRY_LIMIT
  active_lt : active s → s.attempts < REPAIR_ATTEMPTS
  verifying_evidence : s.phase = .verifying → s.evidence = true

/-- A fresh Issue: opened, nothing spent. -/
def init (paused : Bool := false) : St :=
  { phase := .triage, attempts := 0, retirements := 0, progress := 0, manual := 0,
    providerHeld := false, paused := paused, evidence := false, byOwner := false }

theorem init_inv (p : Bool) : Inv (init p) := by
  constructor <;> simp [init, REPAIR_ATTEMPTS, MAX_RETIREMENTS, MAX_PROGRESS_RETIREMENTS, MANUAL_RETRY_LIMIT]

/-! ### Safety -/

theorem fail_inv (s : St) (p : Bool) (h : Inv s) (ha : s.attempts < REPAIR_ATTEMPTS) : Inv (fail s p) := by
  have := h.retirements_le; have := h.progress_le; have := h.manual_le
  unfold fail
  simp only [REPAIR_ATTEMPTS, MAX_RETIREMENTS, MAX_PROGRESS_RETIREMENTS, MANUAL_RETRY_LIMIT] at *
  split
  · constructor <;> simp [active, REPAIR_ATTEMPTS, MAX_RETIREMENTS, MAX_PROGRESS_RETIREMENTS, MANUAL_RETRY_LIMIT] <;> omega
  · split
    · rename_i _ hp
      simp only [Bool.and_eq_true, decide_eq_true_eq] at hp
      constructor <;> simp [active, REPAIR_ATTEMPTS, MAX_RETIREMENTS, MAX_PROGRESS_RETIREMENTS, MANUAL_RETRY_LIMIT] <;> omega
    · split
      · constructor <;> simp [active, REPAIR_ATTEMPTS, MAX_RETIREMENTS, MAX_PROGRESS_RETIREMENTS, MANUAL_RETRY_LIMIT] <;> omega
      · constructor <;> simp [active, REPAIR_ATTEMPTS, MAX_RETIREMENTS, MAX_PROGRESS_RETIREMENTS, MANUAL_RETRY_LIMIT] <;> omega

/-- Spec S4 (bounded retries): every step keeps attempts ≤ REPAIR_ATTEMPTS, retirements ≤ MAX_RETIREMENTS,
progress exemptions ≤ MAX_PROGRESS_RETIREMENTS and manual retries ≤ MANUAL_RETRY_LIMIT. -/
theorem step_inv {e : Event} {s s' : St} (h : Inv s) (hs : Step e s s') : Inv s' := by
  have h1 := h.attempts_le; have h2 := h.retirements_le; have h3 := h.progress_le; have h4 := h.manual_le
  have h5 := h.active_lt; have h6 := h.verifying_evidence
  simp only [Step, apply] at hs
  cases e <;> simp only at hs
  all_goals first
    | (split at hs <;> first | (cases hs) | skip)
    | skip
  all_goals (try (rename_i hc; injection hs with hs; subst hs))
  all_goals first
    | (apply fail_inv _ _ h; apply h5; simp_all [active])
    | (constructor <;> simp_all [active, terminal, REPAIR_ATTEMPTS, MAX_RETIREMENTS, MAX_PROGRESS_RETIREMENTS,
        MANUAL_RETRY_LIMIT] <;> omega)
    | skip

/-- Spec S1 (terminal is absorbing): from done / closed the factory has no step; only a human reopen leaves. -/
theorem terminal_absorbing {e : Event} {s s' : St} (ht : terminal s) (hs : Step e s s') : e = .reopen := by
  simp only [Step, apply] at hs
  rcases ht with ht | ht <;>
  cases e <;> simp_all [terminal, fail]

/-- Spec S2 (holds block dispatch): an agent is dispatched only when neither factory:paused / factory:held nor the
provider refusal hold is active (src/invoke.ts providerHold / repositoryHolds, src/reconcile.ts triageHold). -/
theorem holds_block_dispatch {s s' : St} (hs : Step .dispatch s s') :
    s.paused = false ∧ s.providerHeld = false := by
  simp only [Step, apply] at hs
  split at hs
  · rename_i hc; exact ⟨hc.2.1, hc.2.2⟩
  · cases hs

/-- Spec S2b: a paused Issue is not admitted by Triage (docs/labels.md: removing factory:paused nominates Triage). -/
theorem pause_blocks_admission {s s' : St} (hs : Step .triageAdmit s s') : s.paused = false := by
  simp only [Step, apply] at hs
  split at hs
  · rename_i hc; exact hc.2
  · cases hs

/-- Spec S3 (no done without evidence): an Issue becomes done only through the verification step, from verifying,
with a done:<sha> / done:pr-<N> evidence label present. -/
theorem done_requires_evidence {e : Event} {s s' : St} (hs : Step e s s') (hd : s'.phase = .done)
    (hn : s.phase ≠ .done) : e = .verifyPass ∧ s.phase = .verifying ∧ s.evidence = true := by
  simp only [Step, apply] at hs
  cases e <;> simp only at hs <;> (try split at hs) <;> (try cases hs) <;>
    (try (rename_i hc; injection hs with hs; subst hs)) <;> simp_all [terminal, fail] <;>
    (repeat' split at hd) <;> simp_all

/-- Spec S5 (closed only on purpose): an Issue enters closed only by an explicit close (Triage not-planned or a
human), never as a side effect of a failure, a hold or a retry. -/
theorem closed_only_by_close {e : Event} {s s' : St} (hs : Step e s s') (hc : s'.phase = .closed)
    (hn : s.phase ≠ .closed) : e.isClose = true := by
  simp only [Step, apply] at hs
  cases e <;> simp only at hs <;> (try split at hs) <;> (try cases hs) <;>
    (try (rename_i hc'; injection hs with hs; subst hs)) <;> simp_all [Event.isClose, terminal, fail] <;>
    (repeat' split at hc) <;> simp_all

/-- Spec S6 (no deadlock toward done): every non-terminal state satisfying the invariant enables an event that is
neither disruptive nor a close, so a run can always move toward done. -/
theorem progress_enabled (s : St) (h : Inv s) (hn : ¬ terminal s) :
    ∃ e, e.disruptive = false ∧ e.isClose = false ∧ (apply e s).isSome = true := by
  have hv := h.verifying_evidence
  cases hp : s.phase <;> simp only [terminal, hp] at hn <;> (try simp at hn)
  · cases hq : s.paused
    · exact ⟨.triageAdmit, rfl, rfl, by simp [apply, hp, hq]⟩
    · exact ⟨.unpause, rfl, rfl, by simp [apply, hp, hq, terminal]⟩
  · cases hq : s.paused
    · cases hr : s.providerHeld
      · exact ⟨.dispatch, rfl, rfl, by simp [apply, hp, hq, hr]⟩
      · exact ⟨.holdExpire, rfl, rfl, by simp [apply, hp, hr, terminal]⟩
    · exact ⟨.unpause, rfl, rfl, by simp [apply, hp, hq, terminal]⟩
  · exact ⟨.deliver, rfl, rfl, by simp [apply, hp]⟩
  · exact ⟨.verifyPass, rfl, rfl, by simp [apply, hp, hv hp]⟩
  · exact ⟨.ownerInfo, rfl, rfl, by simp [apply, hp]⟩
  · exact ⟨.ownerEvidence, rfl, rfl, by simp [apply, hp]⟩

/-! ### Stage abstraction: the model's states read as the board stage of packages/core/src/stage.ts -/

/-- The GitHub / state-store labels a model state carries. -/
def labelsOf (s : St) : IssueLike :=
  match s.phase with
  | .done => { state := "closed", stateReason := some "completed", labels := [] }
  | .closed => { state := "closed", stateReason := some "not_planned", labels := [] }
  | ph =>
    { state := "open", stateReason := none,
      labels := (if s.evidence then ["done:pr-1"] else []) ++ (if s.paused then ["factory:paused"] else []) ++
        (match ph with
          | .queued => ["factory:queued"] | .running => ["factory:tracking"] | .human => ["factory:blocked"]
          | .backlog => ["factory:backlog"] | _ => []) }

def stageOf (s : St) : IssueStage :=
  match s.phase with
  | .done => .completed
  | .closed => .closed
  | ph =>
    if s.evidence then .verifying else if s.paused then .human_required else
    match ph with
    | .triage => .triage | .queued => .queued | .running => .in_progress | .verifying => .verifying
    | .human => .human_required | .backlog => .backlog | _ => .triage

/-- Spec C5: on every state satisfying the invariant's evidence clause, the model's abstraction agrees with the
shared classifier `issueStage`. -/
theorem stage_abstraction (s : St) (hv : s.phase = .verifying → s.evidence = true) :
    issueStage (labelsOf s) = stageOf s := by
  rcases s with ⟨ph, _, _, _, _, _, paused, evidence, _⟩
  cases ph <;> cases paused <;> cases evidence <;> first | rfl | (simp at hv)

end Formal.Issue
