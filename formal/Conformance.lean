import Formal
/-
Run with `lake env lean --run Conformance.lean > conformance/model.json`. Prints formal/conformance/model.json: the facts of the Lean model that code must agree with. CI regenerates it and
fails if the committed copy differs (proof ↔ golden), then formal/conformance/check-core.mjs (ledger) and
tests/formal-conformance.test.mjs (gh-intel/hikaevi) compare the code with it (golden ↔ code).
-/
open Formal

/-- Label vocabulary of the stage table. "Factory:Paused" checks the case folding. -/
def VOCAB : List String :=
  ["done:pr-1", "factory:paused", "factory:blocked", "needs-info", "factory:backlog", "improvement:observation",
   "factory:tracking", "factory:in-progress", "factory:queued", "ready-for-doing", "factory:duplicate",
   "factory:held", "Factory:Paused"]
def STATES : List String := ["open", "closed"]
def REASONS : List (Option String) := [none, some "not_planned", some "completed"]

def labelsOfMask (mask : Nat) : List String :=
  (VOCAB.zipIdx.filter fun (_, i) => (mask >>> i) % 2 == 1).map (·.1)

def stageIndex (s : IssueStage) : Nat := (ISSUE_STAGES.idxOf s)

/-- Row r: state = STATES[r % 2], reason = REASONS[(r / 2) % 3], labels = labelsOfMask (r / 6). -/
def stageTable : String := Id.run do
  let mut out := ""
  for r in [0:(2 ^ VOCAB.length) * 6] do
    let i : IssueLike := { state := STATES[r % 2]!, stateReason := REASONS[(r / 2) % 3]!,
                           labels := labelsOfMask (r / 6) }
    out := out ++ toString (stageIndex (issueStage i))
  return out

def storedTable : String := Id.run do
  let mut out := ""
  for m in [0:2 ^ VOCAB.length] do
    out := out ++ toString (stageIndex (storedStage (labelsOfMask m)))
  return out

def q (s : String) : String := "\"" ++ s ++ "\""
def arr (xs : List String) : String := "[" ++ ", ".intercalate (xs.map q) ++ "]"

def main : IO Unit := do
  let pairs := Pr.DECISIONS.map fun (a, b) => q a ++ ": " ++ q b
  IO.println <| "{\n" ++ ",\n".intercalate [
    "  \"vocab\": " ++ arr VOCAB,
    "  \"states\": " ++ arr STATES,
    "  \"reasons\": [null, \"not_planned\", \"completed\"]",
    "  \"issue_stages\": " ++ arr (ISSUE_STAGES.map IssueStage.name),
    "  \"stage_table\": " ++ q stageTable,
    "  \"stored_stage_table\": " ++ q storedTable,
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
    "  \"release_waiting\": " ++ arr Pr.RELEASE_WAITING,
    "  \"recurrence_ladder\": [" ++ ", ".intercalate (Ladder.RECURRENCE_LADDER.map fun r =>
      "{\"model\": " ++ q r.model ++ ", \"effort\": " ++ q r.effort ++ "}") ++ "]"
  ] ++ "\n}"
