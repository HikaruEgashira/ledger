# Stall causes seen

## Outage-exhausted job kept peer_ok
- Symptom: queue job `exhausted`, `peer_ok: true`, never revived after the outage ended.
- Confirm: the job's last session result has `duration_api_ms":0` and `<synthetic>` replies; `logs/auth-watch.json` shows an expiry window over the failed attempts.
- Cause: a peer succeeded between the first failure and the outage, and `peer_ok` stuck, so later outage failures counted as the PR's own.
- Recovery: `doctor.py revive --execute URL`.
- Fix: e1637eb resets `peer_ok` on every failure.
