# Core SDK: `@hikae/ledger-core`

ローカルアプリは同じチェックアウトの `packages/core/src` を Bun から直接読み込む。別リポジトリのホストは公開パッケージのバージョンを固定する。

## Package

- Name: `@hikae/ledger-core`, source `packages/core`, ESM, TypeScript with bundled `.d.ts`, zero runtime deps.
- See [`exports` in the package manifest](../packages/core/package.json) for the root and subpaths, including `./taskMetrics`.
- Node >= 22. No `fs`, network, AWS, GitHub or LLM SDK imports: the core is a set of pure functions plus port interfaces.

## API boundary

| Layer | In core | Host-specific |
| --- | --- | --- |
| Model tiers | `TierPolicy`, `seedFor`, `tierFor`, `evolve` (ladder, promote/demote gate, cooldown) | policy data (a host `src/modelTiers.json`, ledger seeds), where outcomes/learned are stored, route file format |
| Issue stage | `ISSUE_STAGES`, `issueStage` (GitHub state + `IssueFactoryState` -> triage/queued/in_progress/verifying/human_required/backlog/completed/closed) | webhook normalisation, admission blockers, board rendering |
| Ports | `StateStore`, `Clock` | DynamoDB/S3 adapters (a host), SQLite/files (ledger) |

Planned next (each a minor release): GitHub and LLM ports.

0.2.0 のルート export は PR のレビュー・リリース遷移、回答と履歴の生成、表示用カードを提供する。0.3.0 では `applyIssue`、`withStoredLabels`、`toIssueCard` を追加した。キューの待機理由はホストが関数として渡す。0.5.0 では `issueStage` と `applyIssue` の入力をラベルから構造化フィールド `IssueFactoryState` (`factory`) に変え、`withStoredLabels` を `withStoredState` に置き換えた。人がラベルで操作するホストは、ラベルをフィールドに変換してから渡す。

## Versioning and release

- semver; `0.x` minors may break, documented in the release notes.
- Release = push tag `core-v<version>` matching `packages/core/package.json`; `.github/workflows/core-release.yml`
  publishes through npm trusted publishing (OIDC, `--provenance`, no `NPM_TOKEN`).
- Hosts pin an exact version and take upgrades through Dependabot PRs whose CI runs the host's contract tests.

公開したタグをチェックアウトし、リポジトリのルートで `bash scripts/verify-core-distribution.sh "$(jq -r .version packages/core/package.json)"` を実行する。対象バージョンの tarball を公開 URL から取得し、SHA-512 を照合してから、空の Bun キャッシュを使用して主要な export を読み込む。公開直後に HTTP 404 が返る場合はレジストリへの反映後に再実行する。

## Migration

1. tiers: a host `src/modelTiers.ts` and ledger `app/src/lib/tiers.ts` delegate `tierFor`/`evolve` to the core.
   ledger's two-step haiku/default routing is the ladder `["haiku", "default"]` with a gate on outcome kind.
2. stage: a host `issueStage` re-exports the core.
3. ledger row transitions, summarizer schema, storage ports.

## Divergence inventory

Rule: the core keeps the union of both sides' capabilities. Status: **core** = merged in
`@hikae/ledger-core` 0.1.0; **next** = designed here, lands in a later minor.

| Concept | ledger impl | host impl | Unified core design | Features merged | Status |
| --- | --- | --- | --- | --- | --- |
| Model tiers | `app/src/lib/tiers.ts`: binary haiku/`worker_command`, `{tier:{model,effort}\|null}`, gate by kind (`authored`,`task`), cooldown on `tier===null`, `tier_learned` (SQLite) | `src/modelTiers.ts`: 3-step ladder, `{model}`, `gated` per scope, cooldown on `demote*` reason, `route()` fallback, controller item `model-tiers` | `TierPolicy{ladder, default, effort?, scopes{model,gated,effort}}`, `evolve(..., {gate})`, `route()`, `fromLegacyLearned()` | ladder (h) + effort (l) + pluggable gate (l kind / h scope) + route fallback (h) + legacy shape migration (l) | core |
| PR row statuses | `app/src/ledger.ts` `ACTIVE_/ALL_STATUSES`; authored `mine_*` | `src/ledger.ts` same 17 + `PRE_MERGE` + `invalidate()` + events | `pr.ts`: `ALL_STATUSES`, `PRE_MERGE`, `AUTHORED_STATUSES`, `INVALIDATION_EVENTS`, `invalidate()` | authored statuses (l) + PRE_MERGE/invalidate (h) | core |
| Issue / task stage | `tasks.ts` `Ball` triage/mine/theirs/human/done → `taskCard` | `issueStage` 8 stages from the stored factory state, `blocker`, `history[]` | `stage.ts` `ISSUE_STAGES`/`issueStage`; next: `ballToStage()` mapping Ball onto stages, `blocker` + `history` on the row type | stages (h) + ball ownership (l) | core (stages), next (ball) |
| Job queue / dispatch | `queue.ts` waiting/running/done/exhausted, attempts, revivals, `rate_limited_until` | dispatch slots, `LOCK_PHASES`, `VERIFY_PHASES` | next: `JobState` + attempts/revival + lock/verify phases in one job type | both | next |
| Holds | `doctor-holds.ts` reasons, task `HOLD`, escalation `gate()` | `factory:paused`/`factory:held`, provider hold, failure-count holds, leases, owner `Hold` at head | `holds.ts`: `Hold{key, reason, by, at, until?, head_sha?}`, `HOLD_REASONS` union, `holdActive`, `labelHolds` | every reason of both + expiry (h leases) + head-bound (h owner hold) | core |
| Decision / summary | `auto-decide.ts` precedent answers + memory; answer `{choice,at,by}`; `session-summary.ts` `{url,session_id,at,text}` | `scripts/summarizer.ts` `{summary_ja, decisions[{question_ja, options[{id,label_ja,description_ja}]}]}`; row `decision{action,reason,summary,owner_view,corrected_from}`, fixed OPTIONS, owner correction | next: `Decision{action, reason, summary, options[{id,label,description}], answer{choice,by:human\|auto,precedent?}, corrected_from?}`, `Summary{text, lang, session_id?}` | precedent/auto answer + memory (l) + option ids, i18n labels, owner correction (h) | next |
| State store | SQLite `collections/docs/logs` via `store.rows/append/doc/setDoc` | S3 per-repo JSON / DynamoDB pk/sk, conditional `version`, due index, labels | `ports.ts` `StateStore{get,put,update}` + `Clock`; next: `version` (optimistic), `due()` query, log sink port | logs (l) + versioning/due index (h) | core (base), next |
| Config | TOML: `org`, `exclude_repos`, `[[scopes]]`, `session_summary`, `concurrency`, `github_reserve` | JSON: `allowed_owners`, `excluded_repositories`, `review_scopes`, `summarizer{}`, daily limits, `model_routing` | next: core `CoreConfig` schema with canonical names (`owners`, `excluded_repositories`, `scopes`, `summarizer`, `budget{concurrency, reserve, daily_limit}`) and per-host aliases read for one minor | all keys of both; old names accepted as aliases | next |
