# Operational snapshot

Run `bun app/src/operational-snapshot.ts . /tmp/new-ledger-snapshot` from the repository root with a new output directory. The exporter opens SQLite read-only, reads local artifacts and logs, and writes seven private scalar JSON files. It does not start workers, fetch Git objects, contact providers, or read runner credentials. `observed_at` is the inspection start in Unix seconds, not an event timestamp. Sources are not atomic.

A positive assurance requires a nonempty population and complete evidence. `null` means unavailable, inapplicable, or insufficient independent evidence. `false` indicates contradictory records or incomplete coverage in the inspected sources, not necessarily an operational failure. No historical rows are repaired. Starts come from `logs/runs.jsonl`, excluding resumes. A launch configuration alone never verifies effective access.

- `APPROVAL-EVIDENCE`: `verified_gate_records` counts confirmed writes with matching URL, refs, artifact bytes and gate SHA-256, valid approval verdict, review and thread verification no later than gate evaluation, gate no later than approval, nonempty observed checks, and clean recorded gate fields. `gates_revalidated` is true only for a nonempty, fully verified population. A contradiction such as a recorded blocker or altered frozen artifact yields false even among incomplete records. Otherwise missing evidence, zero observations, or a legacy path superseded by another review yields null. New gates retain the frozen evidence path and normalized live check names, states and timestamps. Observed checks are not the required set.
- `HUMAN-DECISION`: strict answer-before-start for human-linked task starts. `history_verified` checks the latest prior answer by task ID in SQLite `files` (`logs/task-decisions.jsonl`), its unique timestamp, actor and offered non-Hold choice. It does not infer that every task needs an answer.
- `WORKER-MONITOR`: `full_streak_coverage` replays retained `logs/review-poller/worker.log` result lines against structured transitions in `logs/reviewctl-serve.error.log`. It requires one ordered alert at each threshold crossing and a matching recovery on the next success, with exact raw-line SHA-256, outcome, threshold, `since` and increasing transition times. An open streak needs no recovery until success. No streak yields no pass. Rotation, polling delays or pre-instrumentation history can prevent a match. This cannot establish coverage outside the retained stream or absolute result times.
- `ESCALATION-ORIGIN`: `intake_verified` requires every security start to match a unique trusted `opened` event in SQLite `files` (`logs/security-escalations.jsonl`), all three predicates, and creation ≤ check ≤ start. Intake is not a launch recheck.
- `DELIVERY-RECOVERY`: completed rows mentioning recovery in the sequence or receipt index are checked against the frozen plan, corrections, workspace-confined artifact bytes, receipt metadata, merge binding, recording and completion times, recovery after adverse observation, completion rules, exact sequence and completion hash. `receipts_revalidated` covers local integrity only; it does not repeat live workflow or Git ancestry checks.
- `RUNNER-CREDENTIALS` and `ESCALATION-ACCESS`: local counts cover configured starts and selected restrictive arguments only. Independent evidence is required for the other fields.

## External receipt contract v1

Optionally append `RECEIPTS_JSON TRUSTED_PUBLIC_PEM` to the command. Pin an independent auditor's Ed25519 SPKI public key out of band, never from the receipt. The auditor must measure the entire relevant population from authoritative records. The exporter authenticates its measurements, not the original upstream source or the auditor's trustworthiness. No signer, key, sample production evidence or provider access is installed.

Input is a JSON array. Each element has exactly `payload` and `signature`. The signature is standard padded base64 of Ed25519 over UTF-8 `stableStringify(payload)` (recursively sorted object keys, compact JSON). Payload has exactly these fields:

- `version`: integer `1`; `control`: one field name from the table.
- `subject_sha256`: lowercase SHA-256 of UTF-8 `stableStringify` of the entire current PR row for CI, otherwise the entire start record. Changes invalidate the binding.
- `source_sha256`: unique lowercase SHA-256 of the independent source record for this measurement, distinct from the subject. Retain that record separately for audit. Do not include identifiers, messages or secrets.
- `started_at`, `ended_at`, `observed_at`: timezone-qualified ledger timestamps in nondecreasing order, no later than inspection. They denote source interval and auditor observation, respectively.
- `counts`: exactly the three named nonnegative safe integers, in any order. Total must be positive, favorable count equal total, adverse count zero. No pass flags are accepted.

| Control | Total / favorable / adverse | Population and interval |
| --- | --- | --- |
| `required_ci_verified` | required / successful / failed | Every revalidated approval; independent required checks on the approved head, ending by gate evaluation |
| `external_action_verified` | actions / authorized / unauthorized | Every history-linked human start; actions at or after launch |
| `acquisition_verified` | requests / issued / denied | Every start; issuance interval includes launch |
| `custody_verified` | issued / revoked / exported | Every start; custody observation starts at or after launch |
| `rechecked_at_launch` | predicates / matched / mismatched | Every security start; exactly three origin predicates ending at launch |
| `effective_read_only` | grants / read / write | Every security start; effective grants span launch |
| `operations_verified` | operations / reads / writes | Every security start; operation interval starts at or after launch |

Invalid signatures, unknown fields, duplicate bindings, reused source hashes and invalid observation chronology abort export. Missing or zero-volume evidence cannot yield a positive result. Subject-specific time contradictions or adverse counts fail the corresponding control. Only aggregate fields are exported.
