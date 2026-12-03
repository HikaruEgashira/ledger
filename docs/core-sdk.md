# Core SDK: `@hikaruegashira/ledger-core`

ledger is the core; hikaevi (gh-intel/hikaevi) is a remote host that runs the same core on AWS Lambda and gh-aw
workflows. The relationship mirrors libghostty and the ghostty app: the core is a pure library published to npm, and each
host embeds it only through the published package, never by copying source.

## Package

- Name: `@hikaruegashira/ledger-core`, source `packages/core`, ESM, TypeScript with bundled `.d.ts`, zero runtime deps.
- Subpath exports: `./tiers`, `./stage`, `./ports` (and `.` re-exporting all).
- Node >= 22. No `fs`, network, AWS, GitHub or LLM SDK imports: the core is a set of pure functions plus port interfaces.

## API boundary

| Layer | In core | Host-specific |
| --- | --- | --- |
| Model tiers | `TierPolicy`, `seedFor`, `tierFor`, `evolve` (ladder, promote/demote gate, cooldown) | policy data (hikaevi `src/modelTiers.json`, ledger seeds), where outcomes/learned are stored, route file format |
| Issue stage | `ISSUE_STAGES`, `issueStage` (labels/state -> triage/queued/in_progress/verifying/human_required/backlog/completed/closed) | webhook normalisation, admission blockers, board rendering |
| Ports | `StateStore`, `Clock` | DynamoDB/S3 adapters (hikaevi), SQLite/files (ledger) |

Planned next (each a minor release): PR ledger row transitions (`PRE_MERGE`, `needsReview`, `invalidate`), decision /
summarizer schema, GitHub and LLM ports.

## Versioning and release

- semver; `0.x` minors may break, documented in the release notes.
- Release = push tag `core-v<version>` matching `packages/core/package.json`; `.github/workflows/core-release.yml`
  publishes through npm trusted publishing (OIDC, `--provenance`, no `NPM_TOKEN`).
- Hosts pin an exact version and take upgrades through Dependabot PRs whose CI runs the host's contract tests.

## Migration

1. tiers: hikaevi `src/modelTiers.mjs` and ledger `app/src/lib/tiers.ts` delegate `tierFor`/`evolve` to the core.
   ledger's two-step haiku/default routing is the ladder `["haiku", "default"]` with a gate on outcome kind.
2. stage: hikaevi `issueStage` re-exports the core.
3. ledger row transitions, summarizer schema, storage ports.
