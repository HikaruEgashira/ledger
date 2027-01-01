import Formal
/-
Run with `lake env lean --run Conformance.lean > conformance/model.json`. Prints formal/conformance/model.json: the facts of the Lean model that code must agree with. CI regenerates it and
fails if the committed copy differs (proof ↔ golden), then formal/conformance/check-core.ts (ledger) and
a host's conformance tests compare the code with it (golden ↔ code).
-/
open Formal

/-- Boolean fields of `IssueFactoryState` in the stage table: bit k of the mask sets FLAGS[k]. -/
def FLAGS : List String := ["ready", "tracking", "evidence", "paused", "held", "blocked", "needs_info"]
def INTAKE_VALUES : List (Option Intake) := [none, some .queued, some .backlog, some .duplicate]
def STATES : List String := ["open", "closed"]
def REASONS : List (Option String) := [none, some "not_planned", some "completed", some "duplicate"]

/-- factory state k: intake = INTAKE_VALUES[k % 4], flags = the bits of k / 4. -/
def factoryOf (k : Nat) : FactoryState :=
  let bit := fun (n : Nat) => ((k / 4) >>> n) % 2 == 1
  { intake := INTAKE_VALUES[k % 4]!, ready := bit 0, tracking := bit 1, evidence := bit 2, paused := bit 3,
    held := bit 4, blocked := bit 5, needsInfo := bit 6 }

def stageIndex (s : IssueStage) : Nat := (ISSUE_STAGES.idxOf s)

/-- Row r: state = STATES[r % 2], reason = REASONS[(r / 2) % 4], factory = factoryOf (r / 8). -/
def stageTable : String := Id.run do
  let mut out := ""
  for r in [0:(4 * 2 ^ FLAGS.length) * 8] do
    let i : IssueLike := { state := STATES[r % 2]!, stateReason := REASONS[(r / 2) % 4]!, factory := factoryOf (r / 8) }
    out := out ++ toString (stageIndex (issueStage i))
  return out

/-- Request vocabulary of the review table: row m holds the requests whose bit is set in m. -/
def REQUESTS : List Review.Request :=
  [{ source := "github", scope := none, strength := .required, active := true },
   { source := "github", scope := none, strength := .required, active := false },
   { source := "review-poller", scope := some "s", strength := .optional, active := true },
   { source := "review-poller", scope := some "t", strength := .optional, active := false },
   { source := "jira", scope := some "u", strength := .required, active := true }]

def requestsOfMask (mask : Nat) : List Review.Request :=
  (REQUESTS.zipIdx.filter fun (_, i) => (mask >>> i) % 2 == 1).map (·.1)

def b (x : Bool) : String := if x then "1" else "0"

/-- Row m: requested, then scope ("-" = direct). -/
def reviewTable : List String := (List.range (2 ^ REQUESTS.length)).map fun m =>
  let rs := requestsOfMask m
  b (Review.requested rs) ++ (Review.scopeOf rs).getD "-"

/-- Row m: peers bits reviewed, approved, botAuthor, reviewRequired = bits 0..3 of m. -/
def takenTable : String := String.join <| (List.range 16).map fun m =>
  b (Review.takenByOther { reviewed := (m % 2 == 1), approved := ((m / 2) % 2 == 1),
                           botAuthor := ((m / 4) % 2 == 1), reviewRequired := ((m / 8) % 2 == 1) })

/-- Legacy rows: intake (4) × gh (3) × ask (2) × extra mask over EXTRA (4). Row index in that order, intake fastest. -/
def INTAKES : List Review.Intake := [.poller (some "s"), .poller none, .legacyTeam, .other]
def GHS : List (Option Bool) := [none, some false, some true]
def EXTRA : List Review.Request :=
  [{ source := "gitlab-poller", scope := some "u", strength := .optional, active := true },
   { source := "jira", scope := none, strength := .required, active := true }]

def rowTable : List String := Id.run do
  let mut out := []
  for k in [0:4 * 3 * 2 * 4] do
    let extra := (EXTRA.zipIdx.filter fun (_, i) => ((k / 24) >>> i) % 2 == 1).map (·.1)
    let r : Review.Row := { intake := INTAKES[k % 4]!, gh := GHS[(k / 4) % 3]!, ask := (k / 12) % 2 == 1, extra := extra }
    let rs := Review.requestsOf r
    out := out ++ [b (Review.requested rs) ++ (Review.scopeOf rs).getD "-"]
  return out

/-- Peers: every review list of length ≤ 2 over Who × State, × botAuthor × reviewRequired; two bits reviewed, approved. -/
def WHOS : List Review.Who := [.author, .self, .bot, .human]
def STATES5 : List Review.State := [.approved, .changesRequested, .commented, .dismissed, .pending]
def PAIRS : List (Review.Who × Review.State) := WHOS.flatMap fun w => STATES5.map fun s => (w, s)
def REVIEW_LISTS : List (List (Review.Who × Review.State)) :=
  [[]] ++ PAIRS.map (fun x => [x]) ++ PAIRS.flatMap fun x => PAIRS.map fun y => [x, y]

def peersTable : String := String.join <| REVIEW_LISTS.flatMap fun rv =>
  [false, true].flatMap fun bot => [false, true].map fun req =>
    let p := Review.peersOf bot req rv
    b p.reviewed ++ b p.approved ++ b (Review.takenByOther p)

def admissionTable : String := String.join <| [[], ["team"]].flatMap fun owned =>
  [none, some "old", some "team"].flatMap fun scope =>
    let rs : List Review.Request := [⟨"review-poller", scope, .optional, true⟩]
    [[], [(.human, .commented)], [(.human, .approved)]].map fun rv =>
      b (Review.admitted rs (Review.peersOf false false rv) (Review.ownedReview rs owned))

def holdTable : String := String.join <| [false, true].flatMap fun o => [false, true].map fun c => b (Review.holdSettles o c)

/-! Gates, stacks, logins, globs, scopes, targets. Every enumeration below is mirrored in conformance/check-core.ts. -/

def GSTATES : List Gate.State := [.pass, .pending, .fail, .unavailable]
def AGES : List Nat := [0, Gate.ADVISORY_TIMEOUT_MIN, Gate.ADVISORY_TIMEOUT_MIN + 1]
def GATES : List Gate.Gate :=
  [false, true].flatMap fun r => GSTATES.flatMap fun st => AGES.map fun a => { source := "g", required := r, state := st, age := a }
def upTo2 {α} (xs : List α) : List (List α) := [[]] ++ xs.map (fun x => [x]) ++ xs.flatMap fun x => xs.map fun y => [x, y]
def dchar : Gate.Decision → String
  | .go => "g" | .wait => "w" | .blocked => "b"
def gateTable : String := String.join <| (upTo2 GATES).map fun gs => dchar (Gate.decide Gate.ADVISORY_TIMEOUT_MIN gs)
def DECISIONS3 : List Gate.Decision := [.go, .wait, .blocked]
def upTo3 {α} (xs : List α) : List (List α) := upTo2 xs ++ xs.flatMap fun x => xs.flatMap fun y => xs.map fun z => [x, y, z]
def composeTable : String := String.join <| (upTo3 DECISIONS3).map fun ds => dchar (Gate.compose ds)
def schar : Gate.StackPlan → String
  | .single => "1" | .stack => "s" | .skip => "k"
def stackTable : String := String.join <| (List.range 32).flatMap fun m => (upTo2 DECISIONS3).map fun ms =>
  schar (Gate.stackDecision (Gate.StackFacts.mk (m % 2 == 1) ((m / 2) % 2 == 1) ((m / 4) % 2 == 1)
    ((m / 8) % 2 == 1) ((m / 16) % 2 == 1) ms))

def LOGINS : List String := ["", "dev", "Dev", "me", "ME", "coderabbitai", "CodeRabbitAI", "x[bot]", "X[BOT]",
  "app/renovate", "APP/Foo", "peer", "github-actions", "app", "bot", "Émile", "ÉMILE[BOT]", "İme", "ME\u0301"]
def AUTHORS : List String := ["dev", "app/dependabot"]
def wchar : Review.Who → String
  | .unknown => "u" | .author => "a" | .self => "s" | .bot => "b" | .human => "h"
def whoTable : String := String.join <| AUTHORS.flatMap fun a => LOGINS.map fun l => wchar (Review.whoOf l a ["me"])
def botTable : String := String.join <| LOGINS.map fun l => b (Review.isBotLogin l)

def PATTERNS : List String := ["org/infra-*", "org/*", "*/core", "Org/Core", "org/a*b", "org/**", "*", "org/ünï*", "ORG/Ü*"]
def REPOS : List String := ["org/infra-x", "org/infra-", "org/core", "ORG/core", "org/ab", "org/axyb", "org/a-b-c",
  "other/core", "org/infrax", "org/Ünïcode", "ORG/ÜNÏCODE", "org/ünïcode"]
def globTable : String := String.join <| PATTERNS.flatMap fun p => REPOS.map fun r => b (Review.glob p r)

def scopeTable : String := String.join <| (List.range 128).map fun m =>
  b (Review.scopeExcluded (Review.ScopeFacts.mk (m % 2 == 1) ((m / 2) % 2 == 1) ((m / 4) % 2 == 1)
    ((m / 8) % 2 == 1) ((m / 16) % 2 == 1) ((m / 32) % 2 == 1) ((m / 64) % 2 == 1)))

def TSTATUS : List Review.Status := [.candidate, .queued, .approvalPending, .other]
def TVERIF : List Review.Verification := [.none, .pending, .rejected, .unknown, .landed]
def kchar : Option Review.Kind → String
  | none => "-" | some .triage => "t" | some .review => "r" | some .verify => "v"
/-- Row k: status = k % 4, verification = (k / 4) % 5, then bits excluded, draft, admitted, approvedSame, evidence, relevant. -/
def targetTable : String := String.join <| (List.range (4 * 5 * 64)).map fun k =>
  let m := k / 20
  kchar (Review.targetKind (Review.TargetFacts.mk TSTATUS[k % 4]! (m % 2 == 1) ((m / 2) % 2 == 1)
    ((m / 4) % 2 == 1) ((m / 8) % 2 == 1) ((m / 16) % 2 == 1) TVERIF[(k / 4) % 5]! ((m / 32) % 2 == 1)))

/-! Reconciliation: every job a crash could leave × every observation; mirrored in check-core.ts. -/
def JSTATES : List Reconcile.JState := [.waiting, .running, .done, .exhausted]
def KINDS : List Reconcile.Kind := [.review, .authored, .task, .judge]
def bits (n k : Nat) : Bool := (n >>> k) % 2 == 1
def JOBS : List Reconcile.Job := (List.range (4 * 4 * 2 * 128)).map fun k =>
  let m := k / 32
  Reconcile.Job.mk JSTATES[k % 4]! (if bits (k / 16) 0 then 3 else 0) (if bits m 0 then 1 else 0)
    (if bits m 1 then 1 else 0) (if bits m 2 then 1 else 0) KINDS[(k / 4) % 4]! (bits m 3) (bits m 4) (bits m 5) (bits m 6)
def jchar : Reconcile.JState → String
  | .waiting => "w" | .running => "r" | .done => "d" | .exhausted => "x"
def jout : Option Reconcile.Job → String
  | none => "-----"
  | some j => jchar j.state ++ toString j.attempts ++ toString j.head ++ toString j.act ++ toString j.ci
/-- Row: job index (or none first), then target none / owes false / true, then both again with ownAct; the target shows head 0, act 0, ci 0. -/
def reconcileTable : String := String.join <| ((none :: JOBS.map some).flatMap fun oj =>
  let kd := match oj with | some j => j.kind | none => .review
  [none, some (Reconcile.Target.mk 0 0 0 kd false false), some (Reconcile.Target.mk 0 0 0 kd true false),
    some (Reconcile.Target.mk 0 0 0 kd false true), some (Reconcile.Target.mk 0 0 0 kd true true)].map fun ot =>
    jout (Reconcile.step oj ot))

/-! Authored PRs and stacks; mirrored in check-core.ts. -/
def AMERGE : List Authored.Mergeable := [.mergeable, .conflicting, .unknown]
def ASTATE : List Authored.MergeState := [.clean, .hasHooks, .dirty, .blocked, .behind, .blockedThreads, .other]
def ACHECKS : List Authored.Checks := [.none, .success, .failure, .error, .pending, .expected]
def RESP : List Authored.Responded := [⟨true, true⟩, ⟨true, false⟩, ⟨false, true⟩, ⟨false, false⟩]
def rchar : Authored.Reason → String
  | .mergeable => "m" | .draft => "d" | .conflicting => "c" | .ciFailed => "f" | .reRequest => "r"
  | .needsReviewer => "n" | .waitingCi => "w" | .reviewRequested => "q" | .blocked => "b"
  | .behind => "u" | .unresolvedThreads => "t"
def classifyTable : String := String.join <| [false, true].flatMap fun d => AMERGE.flatMap fun m => ASTATE.flatMap fun st =>
  ACHECKS.flatMap fun c => (upTo2 RESP).flatMap fun rs => [0, 1].map fun p =>
    rchar (Authored.classify (Authored.PrFacts.mk d m st c rs p))
def REFS_B : List String := ["main", "a", "b"]
def REFS_H : List (Option String) := [none, some "a", some "b"]
def NODES : List (Option String × Option String) := REFS_B.flatMap fun b => REFS_H.map fun h => (some b, h)
def graphs : List (List Authored.Node) :=
  let mk (xs : List (Option String × Option String)) : List Authored.Node :=
    xs.zipIdx.map fun ((b, h), i) => Authored.Node.mk i b h
  (NODES.map fun x => mk [x]) ++ (NODES.flatMap fun x => NODES.map fun y => mk [x, y]) ++
    (NODES.flatMap fun x => NODES.flatMap fun y => NODES.map fun z => mk [x, y, z])
def stackOfTable : List String := graphs.flatMap fun g => g.map fun row =>
  String.join ((Authored.stackOf row g).map fun n => toString n.id)

/-! Review action over every fact combination; mirrored in check-core.ts. -/
def VERDICTS : List Action.Verdict := [.approve, .changesRequested, .escalation]
def achar : Action.Act → String
  | .review => "r" | .changesRequested => "c" | .escalation => "h" | .waitCi => "w" | .approve => "a"
/-- Row k: verdict = k % 3, then bits of k / 3 in Facts field order (artifact … incomplete). -/
def actionTable : String := String.join <| (List.range (3 * 4096)).map fun k =>
  let m := k / 3
  achar (Action.reviewAction (Action.Facts.mk (bits m 0) (bits m 1) VERDICTS[k % 3]! (bits m 2) (bits m 3) (bits m 4)
    (bits m 5) (bits m 6) (bits m 7) (bits m 8) (bits m 9) (bits m 10) (bits m 11)))

/-! Start decision; mirrored in check-core.ts. Times are 0 (clear), 1 (= now, just ended), 2 (holds), none (endless). -/
def holdOut : Option Start.Hold → String
  | none => "-" | some h => toString (Start.HOLDS.idxOf h)
/-- Row k: bit i of k makes HOLDS[i] hold (endless when i is odd, else until 2); bits 9, 10 = nudge, trigger. -/
def startTable : String := String.join <| (List.range 2048).map fun k =>
  holdOut (Start.startHold ⟨fun h => let i := Start.HOLDS.idxOf h
    if bits k i then (if i % 2 == 1 then none else some 2) else some 1, bits k 9, bits k 10⟩ 1)
def hostTable : String := String.join <| (List.range 8).map fun k =>
  match Start.hostHold (fun h => if bits k (Start.HOST_HOLDS.idxOf h) then some 2 else some 1) 1 with
  | none => "-" | some h => toString (Start.HOST_HOLDS.idxOf h)
def routeTable : String := String.join <| (List.range 32).map fun k =>
  if Start.runsEscalated ⟨bits k 0, bits k 1, bits k 2, bits k 3, bits k 4⟩ then "1" else "0"
def unchangedTable : List String := (List.range 8).map fun s => toString (Start.unchangedHold 60 s)
def reviveTable : String := String.join <| (List.range 320).map fun k =>
  let m := k / 5
  if Start.revivable ⟨bits m 0, bits m 1, bits m 2, bits m 3, bits m 4, bits m 5, k % 5⟩ then "1" else "0"
/-- Ready lists up to 4 jobs over review / kind 0 / kind 1, kind 0 already running 1, caps 2 and 1, slots 0..4. -/
def RKINDS : List (Option Nat) := [none, some 0, some 1]
def readyLists : List (List (Option Nat)) :=
  let step := fun (xs : List (List (Option Nat))) => xs.flatMap fun l => RKINDS.map fun k => l ++ [k]
  [[]] ++ step [[]] ++ step (step [[]]) ++ step (step (step [[]])) ++ step (step (step (step [[]])))
def pickTable : List String := readyLists.flatMap fun l => (List.range 5).map fun s =>
  String.join ((Start.pickStarts l (fun k => if k = 0 then 1 else 0) (fun k => if k = 0 then 2 else 1) s).map fun
    | none => "r" | some k => toString k)
def bchar : Action.Block → String
  | .no => "-" | .lazy => "l" | .hard => "h"
/-- mergeable × state × failed, pending, notGreen. -/
def mergeTable : String := String.join <| [Action.Mergeable.mergeable, .unknown, .other].flatMap fun m =>
  [Action.MergeState.ready, .unstable, .unknown, .other].flatMap fun s => (List.range 8).map fun k =>
    bchar (Action.mergeableBlock m) ++ bchar (Action.stateBlock s (bits k 0) (bits k 1) (bits k 2))

def q (s : String) : String := "\"" ++ s ++ "\""
def arr (xs : List String) : String := "[" ++ ", ".intercalate (xs.map q) ++ "]"

def main : IO Unit := do
  let pairs := Pr.DECISIONS.map fun (a, b) => q a ++ ": " ++ q b
  IO.println <| "{\n" ++ ",\n".intercalate [
    "  \"factory_flags\": " ++ arr FLAGS,
    "  \"factory_intakes\": [null, \"queued\", \"backlog\", \"duplicate\"]",
    "  \"states\": " ++ arr STATES,
    "  \"reasons\": [null, \"not_planned\", \"completed\", \"duplicate\"]",
    "  \"issue_stages\": " ++ arr (ISSUE_STAGES.map IssueStage.name),
    "  \"stage_table\": " ++ q stageTable,
    "  \"constants\": {\"REPAIR_ATTEMPTS\": " ++ toString Issue.REPAIR_ATTEMPTS ++
      ", \"MAX_RETIREMENTS\": " ++ toString Issue.MAX_RETIREMENTS ++
      ", \"MAX_PROGRESS_RETIREMENTS\": " ++ toString Issue.MAX_PROGRESS_RETIREMENTS ++
      ", \"MANUAL_RETRY_LIMIT\": " ++ toString Issue.MANUAL_RETRY_LIMIT ++
      ", \"REFUSAL_PROBE_MS\": " ++ toString Issue.REFUSAL_PROBE_MS ++
      ", \"RELEASE_TIMEOUT_HOURS\": " ++ toString Pr.RELEASE_TIMEOUT_HOURS ++ "}",
    "  \"hold_labels\": {\"human\": \"factory:paused\", \"bot\": \"factory:held\"}",
    "  \"agent_kinds\": " ++ arr ["c", "i", "w"],
    "  \"active_statuses\": " ++ arr Pr.ACTIVE_STATUSES,
    "  \"all_statuses\": " ++ arr Pr.ALL_STATUSES,
    "  \"pre_merge\": " ++ arr Pr.PRE_MERGE,
    "  \"decisions\": {" ++ ", ".intercalate pairs ++ "}",
    "  \"review_requests\": [" ++ ", ".intercalate (REQUESTS.map fun r =>
      "{\"source\": " ++ q r.source ++ ", \"scope\": " ++ q (r.scope.getD "direct") ++ ", \"strength\": " ++
      q (if r.strength = .required then "required" else "optional") ++ ", \"active\": " ++ (if r.active then "true" else "false") ++ "}") ++ "]",
    "  \"review_table\": " ++ arr reviewTable,
    "  \"taken_table\": " ++ q takenTable,
    "  \"admission_table\": " ++ q admissionTable,
    "  \"row_table\": " ++ arr rowTable,
    "  \"peers_table\": " ++ q peersTable,
    "  \"hold_table\": " ++ q holdTable,
    "  \"advisory_timeout_min\": " ++ toString Gate.ADVISORY_TIMEOUT_MIN,
    "  \"gate_table\": " ++ q gateTable,
    "  \"compose_table\": " ++ q composeTable,
    "  \"stack_table\": " ++ q stackTable,
    "  \"logins\": " ++ arr LOGINS,
    "  \"authors\": " ++ arr AUTHORS,
    "  \"who_table\": " ++ q whoTable,
    "  \"bot_table\": " ++ q botTable,
    "  \"patterns\": " ++ arr PATTERNS,
    "  \"repos\": " ++ arr REPOS,
    "  \"glob_table\": " ++ q globTable,
    "  \"scope_table\": " ++ q scopeTable,
    "  \"target_table\": " ++ q targetTable,
    "  \"max_attempts\": " ++ toString Reconcile.MAX_ATTEMPTS,
    "  \"reconcile_table\": " ++ q reconcileTable,
    "  \"classify_table\": " ++ q classifyTable,
    "  \"stackof_table\": " ++ arr stackOfTable,
    "  \"action_table\": " ++ q actionTable,
    "  \"merge_table\": " ++ q mergeTable,
    "  \"start_holds\": " ++ arr (Start.HOLDS.map Start.Hold.name),
    "  \"host_holds\": " ++ arr (Start.HOST_HOLDS.map Start.HostHold.name),
    "  \"start_table\": " ++ q startTable,
    "  \"host_table\": " ++ q hostTable,
    "  \"route_table\": " ++ q routeTable,
    "  \"unchanged_table\": " ++ arr unchangedTable,
    "  \"max_revivals\": " ++ toString Start.MAX_REVIVALS,
    "  \"revive_table\": " ++ q reviveTable,
    "  \"pick_table\": " ++ arr pickTable,
    "  \"release_waiting\": " ++ arr Pr.RELEASE_WAITING,
    "  \"recurrence_ladder\": [" ++ ", ".intercalate (Ladder.RECURRENCE_LADDER.map fun r =>
      "{\"model\": " ++ q r.model ++ ", \"effort\": " ++ q r.effort ++ "}") ++ "]"
  ] ++ "\n}"
