# Operational snapshot

From the repository root, run `bun app/src/operational-snapshot.ts . /tmp/new-ledger-snapshot` with a new private output path. This reads SQLite in read-only mode and reads local logs; it never starts workers or contacts a provider. Seven `<CONTROL-ID>.json` files contain scalar counts, booleans and nulls. `observed_at` is the Unix second the local inspection started, not a new timestamp for historical events. The files are not an atomic cross-source snapshot.

- `APPROVAL-EVIDENCE`: approvals and recorded pre-write gates in current PR rows. The gate uses the evaluator's observed checks, not an independent list of required checks.
- `HUMAN-DECISION`: task starts with a human answer and strict answer-before-start ordering. This does not prove subsequent external actions.
- `RUNNER-CREDENTIALS`: configured starts, not provider acquisition or custody.
- `WORKER-MONITOR`: retained structured stderr alerts and linked recoveries. Polling can miss intermediate streaks. Digests identify raw result lines without including messages.
- `ESCALATION-ORIGIN`: initial intake matches linked to security starts, not a new check on reopen or launch.
- `ESCALATION-ACCESS`: selected profile and deny-list arguments, not effective authorization or operation history.
- `DELIVERY-RECOVERY`: completed rows with recovery in the completion sequence. The exporter does not revalidate artifacts.

Run counts use `logs/runs.jsonl` start records, excluding resumed sessions. Missing sources and unobserved assurances are null. Zero counts represent no matching records in a source, not successful control verification. No historical records are rewritten. Restart the local service through its normal operator-managed lifecycle to collect new events.
