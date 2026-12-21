# Scheduling

ledger never pauses work by time of day. It polls GitHub less often when humans are quiet, and starts a worker for a mention at once.

## Poll cadence

- `app/src/lib/cadence.ts` counts human messages from synced threads by hour, split into weekdays and weekends, in the configured `timezone` (default UTC). Messages by `task_self_authors` are excluded.
- Interval = base × peak hourly rate / current hourly rate, between the base (`--interval`, default 60 s) and 30 minutes (`MAX_LOOP_MS` in `app/src/server.ts`).
- Each hour is smoothed with its neighbours plus a pseudo-event, so the rate is never zero. The profile is rebuilt hourly.
- The cadence applies to the authored-PR sync loop and to the loop running security, monitor, merge, deployment, delivery, nudge and log ingest. A merge can therefore wait up to 30 minutes in a quiet hour.
- The queue loop keeps its pace: a mention starts a worker at once.

## Scheduled jobs

`app/src/scheduler.ts` runs these at fixed cadences, at any hour:

| Job | Cadence |
| --- | --- |
| `direct-sync`, `mention-sync`, `team-poller`, `decide-gh` | 1 min |
| `request-sync`, `task-sync` | 10 min |
| `retro` | every 100 worker runs |

`[jobs.<name>]` in `config/config.toml` overrides `every_seconds`, `at_hour` (once a day at that hour in `timezone`), `every_runs` or `enabled`. No built-in job uses `at_hour`.

## Follow-up timers

Skills set a follow-up when the ball is on the other side; the queue runs the task again when it fires.

- Default: 2 business days in Asia/Tokyo, sooner if a deadline was stated.
- Waiting on a step, a private-channel draft or an expired credential: [REDACTED] business day 10:00 JST.
- Waiting on CI or apply: 1 hour.

The agent computes business days; no code checks holidays.
