import Formal.Issue
/-
Liveness of an Issue run under explicit fairness assumptions.

"Every Issue eventually reaches done" is false without assumptions: an owner can keep factory:paused forever, the
provider can refuse forever, an owner can close the Issue, and an owner's done:<sha> can be wrong every time. The
theorems below therefore assume `Fair`:

  F0 (quiescence) disruptive events — pause, provider refusal, Triage asking the owner, rejection of an owner's
     evidence, reopen — happen only finitely often.
  F1 (responsiveness) while the run is not terminal, some actor eventually takes a step. On the remote host this is the
     conjunction of: the provider hold turns into a probe after REFUSAL_PROBE_MS (src/reconcile.mjs refusalState);
     the overdue / hourly passes re-dispatch a queued Issue (scripts/review_worker.py STALE_QUEUED, the reconcile
     schedule); a dispatched agent ends within its workflow deadline; the owner eventually answers a
     human_required / backlog Issue (retry, evidence, information or close).

Nothing else is assumed (no proof holes, no added axioms; check.sh enforces it). Under F0 ∧ F1 every run reaches a terminal state and stays there,
and a run in which nobody closes the Issue reaches done.
-/
namespace Formal.Issue

def b2n (b : Bool) : Nat := if b then 1 else 0

def phRank : Phase → Nat
  | .human => 6 | .triage => 5 | .backlog => 4 | .queued => 3 | .running => 2 | .verifying => 1
  | .done => 0 | .closed => 0

/-- Lexicographic (manual retries left, re-admissions left, progress exemptions left, attempts left, phase,
provider hold, pause) packed into one natural number. 0 exactly on terminal states. -/
def rank (s : St) : Nat :=
  if s.isTerminal then 0 else
  1 + phRank s.phase + 7 * (b2n s.providerHeld + 2 * (b2n s.paused + 2 * ((REPAIR_ATTEMPTS - s.attempts) +
    3 * ((MAX_PROGRESS_RETIREMENTS - s.progress) + 4 * ((MAX_RETIREMENTS - s.retirements) +
    3 * (MANUAL_RETRY_LIMIT - s.manual))))))

theorem isTerminal_iff (s : St) : s.isTerminal = true ↔ terminal s := by
  cases h : s.phase <;> simp [St.isTerminal, terminal, h]

theorem rank_pos (s : St) (hn : ¬ terminal s) : 0 < rank s := by
  have : s.isTerminal = false := by
    cases h : s.isTerminal
    · rfl
    · exact absurd ((isTerminal_iff s).1 h) hn
  simp [rank, this]; omega

theorem rank_zero (s : St) (ht : terminal s) : rank s = 0 := by
  simp [rank, (isTerminal_iff s).2 ht]

theorem b2n_le (b : Bool) : b2n b ≤ 1 := by cases b <;> simp [b2n]

theorem fail_rank (s : St) (p : Bool) (h : Inv s) (ha : s.attempts < REPAIR_ATTEMPTS)
    (hn : ¬ terminal s) (hph : s.phase = .running ∨ s.phase = .verifying) : rank (fail s p) < rank s := by
  have h2 := h.retirements_le; have h3 := h.progress_le; have h4 := h.manual_le
  have := b2n_le s.providerHeld; have := b2n_le s.paused
  have hsT : s.isTerminal = false := by
    cases hh : s.isTerminal
    · rfl
    · exact absurd ((isTerminal_iff s).1 hh) hn
  simp only [REPAIR_ATTEMPTS, MAX_RETIREMENTS, MAX_PROGRESS_RETIREMENTS, MANUAL_RETRY_LIMIT] at *
  have hpr : phRank s.phase ≤ 2 := by rcases hph with h | h <;> simp [h, phRank]
  unfold fail rank
  simp only [hsT, REPAIR_ATTEMPTS, MAX_RETIREMENTS, MAX_PROGRESS_RETIREMENTS, MANUAL_RETRY_LIMIT]
  split
  · simp [St.isTerminal, phRank]; omega
  · split
    · rename_i _ hp
      simp only [Bool.and_eq_true, decide_eq_true_eq] at hp
      simp [St.isTerminal, phRank]; omega
    · split
      · simp [St.isTerminal, phRank]; omega
      · simp [St.isTerminal, phRank]; omega

/-- Spec L0 (variant): every non-disruptive step from a non-terminal state strictly decreases `rank`. -/
theorem rank_decreases {e : Event} {s s' : St} (h : Inv s) (hn : ¬ terminal s) (hd : e.disruptive = false)
    (hs : Step e s s') : rank s' < rank s := by
  have h1 := h.attempts_le; have h2 := h.retirements_le; have h3 := h.progress_le; have h4 := h.manual_le
  have h5 := h.active_lt
  have := b2n_le s.providerHeld; have := b2n_le s.paused
  have hsT : s.isTerminal = false := by
    cases hh : s.isTerminal
    · rfl
    · exact absurd ((isTerminal_iff s).1 hh) hn
  simp only [Step] at hs
  cases e <;> simp only [Event.disruptive] at hd
  -- the two failure events go through `fail`
  case repairFail p =>
    simp only [apply] at hs; split at hs
    · rename_i hc; injection hs with hs; subst hs
      exact fail_rank s p h (h5 (by simp [active, hc])) hn (Or.inl hc)
    · cases hs
  case verifyFail =>
    simp only [apply] at hs; split at hs
    · rename_i hc; injection hs with hs; subst hs
      exact fail_rank s false h (h5 (by simp [active, hc.1, hc.2])) hn (Or.inr hc.1)
    · cases hs
  all_goals
    simp only [apply] at hs
    split at hs <;> (try cases hs) <;> (try (injection hs with hs; subst hs))
    all_goals
      rcases s with ⟨ph, a, r, p, m, held, paused, ev, bo⟩
      cases ph <;> cases held <;> cases paused <;>
        simp_all [rank, St.isTerminal, phRank, b2n, terminal, active,
          REPAIR_ATTEMPTS, MAX_RETIREMENTS, MAX_PROGRESS_RETIREMENTS, MANUAL_RETRY_LIMIT] <;> omega

/-! ### Traces and fairness -/

/-- Induction from `k` upward (core Lean has no `Nat.le_induction`). -/
theorem le_rec {k : Nat} {P : Nat → Prop} (base : P k) (succ : ∀ m, k ≤ m → P m → P (m + 1)) :
    ∀ m, k ≤ m → P m := by
  intro m hm
  obtain ⟨d, rfl⟩ := Nat.exists_eq_add_of_le hm
  induction d with
  | zero => exact base
  | succ d ih => exact succ (k + d) (by omega) (ih (by omega))

/-- An execution: `ev n = none` is a stutter (nothing happened between n and n+1). -/
structure Trace where
  st : Nat → St
  ev : Nat → Option Event
  step : ∀ n, match ev n with
    | none => st (n + 1) = st n
    | some e => Step e (st n) (st (n + 1))

/-- The fairness assumptions F0 and F1 (see the header). -/
structure Fair (t : Trace) : Prop where
  quiescence : ∃ N, ∀ n, N ≤ n → ∀ e, t.ev n = some e → e.disruptive = false
  responsive : ∀ n, ¬ terminal (t.st n) → ∃ m, n ≤ m ∧ t.ev m ≠ none

theorem trace_inv (t : Trace) (h0 : Inv (t.st 0)) : ∀ n, Inv (t.st n) := by
  intro n; induction n with
  | zero => exact h0
  | succ n ih =>
    have hs := t.step n
    revert hs; cases t.ev n with
    | none => intro hs; simp only at hs; rw [hs]; exact ih
    | some e => intro hs; exact step_inv ih hs

/-- After quiescence `rank` never increases. -/
theorem rank_mono (t : Trace) (h0 : Inv (t.st 0)) (N : Nat)
    (hq : ∀ n, N ≤ n → ∀ e, t.ev n = some e → e.disruptive = false) :
    ∀ k m, N ≤ k → k ≤ m → rank (t.st m) ≤ rank (t.st k) := by
  intro k m hk hkm
  revert m
  refine le_rec (P := fun m => rank (t.st m) ≤ rank (t.st k)) (Nat.le_refl _) ?_
  intro m hkm ih
  · 
    have hs := t.step m
    revert hs
    cases he : t.ev m with
    | none => intro hs; simp only at hs; rw [hs]; exact ih
    | some e =>
      intro hs
      have hd := hq m (by omega) e he
      by_cases ht : terminal (t.st m)
      · have := terminal_absorbing ht hs; subst this; simp [Event.disruptive] at hd
      · exact Nat.le_trans (Nat.le_of_lt (rank_decreases (trace_inv t h0 m) ht hd hs)) ih

/-- Spec L1: under F0 ∧ F1, from any time on, the run reaches a terminal state (done or closed). -/
theorem eventually_terminal_from (t : Trace) (fair : Fair t) (h0 : Inv (t.st 0)) :
    ∀ k, ∃ m, k ≤ m ∧ terminal (t.st m) := by
  obtain ⟨N, hq⟩ := fair.quiescence
  have key : ∀ r k, N ≤ k → rank (t.st k) ≤ r → ∃ m, k ≤ m ∧ terminal (t.st m) := by
    intro r
    induction r with
    | zero =>
      intro k _ hr
      refine ⟨k, Nat.le_refl _, ?_⟩
      exact Classical.byContradiction fun hn => by have := rank_pos _ hn; omega
    | succ r ih =>
      intro k hk hr
      by_cases hkt : terminal (t.st k)
      · exact ⟨k, Nat.le_refl _, hkt⟩
      obtain ⟨m, hkm, hev⟩ := fair.responsive k hkt
      by_cases hmt : terminal (t.st m)
      · exact ⟨m, hkm, hmt⟩
      obtain ⟨e, he⟩ := Option.ne_none_iff_exists'.1 hev
      have hs := t.step m
      rw [he] at hs
      have hdec := rank_decreases (trace_inv t h0 m) hmt (hq m (by omega) e he) hs
      have hmono := rank_mono t h0 N hq k m hk hkm
      obtain ⟨m', hm', ht⟩ := ih (m + 1) (by omega) (by omega)
      exact ⟨m', by omega, ht⟩
  intro k
  obtain ⟨m, hm, ht⟩ := key (rank (t.st (max k N))) (max k N) (Nat.le_max_right _ _) (Nat.le_refl _)
  exact ⟨m, by omega, ht⟩

theorem eventually_terminal (t : Trace) (fair : Fair t) (h0 : Inv (t.st 0)) : ∃ n, terminal (t.st n) := by
  obtain ⟨m, _, h⟩ := eventually_terminal_from t fair h0 0; exact ⟨m, h⟩

/-- Spec L2: under F0 ∧ F1 the run eventually stays terminal forever (no factory step leaves done / closed). -/
theorem eventually_always_terminal (t : Trace) (fair : Fair t) (h0 : Inv (t.st 0)) :
    ∃ n, ∀ m, n ≤ m → terminal (t.st m) := by
  obtain ⟨N, hq⟩ := fair.quiescence
  obtain ⟨n, hn, ht⟩ := eventually_terminal_from t fair h0 N
  refine ⟨n, le_rec (P := fun m => terminal (t.st m)) ht ?_⟩
  intro m hnm ih
  · 
    have hs := t.step m
    revert hs
    cases he : t.ev m with
    | none => intro hs; simp only at hs; rw [hs]; exact ih
    | some e =>
      intro hs
      have := terminal_absorbing ih hs; subst this
      have := hq m (by omega) _ he; simp [Event.disruptive] at this

/-- Never closed: in a run with no close event that does not start closed, no state is closed. -/
theorem never_closed (t : Trace) (hno : ∀ n e, t.ev n = some e → e.isClose = false)
    (hc0 : (t.st 0).phase ≠ .closed) : ∀ n, (t.st n).phase ≠ .closed := by
  intro n; induction n with
  | zero => exact hc0
  | succ n ih =>
    have hs := t.step n
    revert hs
    cases he : t.ev n with
    | none => intro hs; simp only at hs; rw [hs]; exact ih
    | some e =>
      intro hs hcl
      have := closed_only_by_close hs hcl ih
      rw [hno n e he] at this; cases this

/-- Spec L3: under F0 ∧ F1, a run in which nobody closes the Issue (no Triage not-planned, no human close)
reaches done, and stays done. -/
theorem reaches_done_unless_closed (t : Trace) (fair : Fair t) (h0 : Inv (t.st 0))
    (hno : ∀ n e, t.ev n = some e → e.isClose = false) (hc0 : (t.st 0).phase ≠ .closed) :
    ∃ n, ∀ m, n ≤ m → (t.st m).phase = .done := by
  obtain ⟨n, hn⟩ := eventually_always_terminal t fair h0
  refine ⟨n, fun m hm => ?_⟩
  rcases hn m hm with h | h
  · exact h
  · exact absurd h (never_closed t hno hc0 m)

/-- Spec L4: a fresh Issue (`init`) satisfies the hypotheses, so L1–L3 apply to every run the factory starts. -/
theorem fresh_issue_reaches_done (t : Trace) (fair : Fair t) (h0 : t.st 0 = init false)
    (hno : ∀ n e, t.ev n = some e → e.isClose = false) :
    ∃ n, ∀ m, n ≤ m → (t.st m).phase = .done :=
  reaches_done_unless_closed t fair (h0 ▸ init_inv false) hno (by rw [h0]; simp [init])

end Formal.Issue
