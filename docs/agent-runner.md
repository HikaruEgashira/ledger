# agent runner と資格情報

ledger は常駐する汎用の agent である。モデルの呼び出し、ログイン、token の更新は利用者が設定する agent runner の責務とする。

## port: `worker_command`

`config/config.toml` の `worker_command` が runner port である。`[worker_commands]` で kind (review, authored, task, triage, security, judge, delivery, batch, sync, dream) ごとに上書きでき、指定のない kind は `worker_command` を使う。`escalate` を設定すると、各 job の最後の試行と、worker が人に上げようとした判断（`gate`）とレビューの `escalation` はその runner（opus などの強いモデル）に引き継がれる。レビューの `escalation` は escalate runner が approve か request-changes で決着させる。runner ごとの違いは `app/src/lib/runner.ts` の adapter に閉じ込め、ledger の他の部分は adapter の `RunnerEvent` だけを見る。

- adapter は `worker_command` から選ばれる (`runnerFor`)。現在は Claude Code (`... -p <prompt>`, 既定) と Codex CLI (`codex exec --json ... <prompt>`)。
- adapter が決めること: プロンプトの差し替え位置、tier 上書き (model/effort) の可否、セッションの固定または runner 自身による採番、再開、禁止ツールの指定、出力イベントの解釈 (開始・ターン終了・メッセージ・usage・利用上限)、起動前チェック。
- セッション ID を runner 自身が採番する場合 (Codex)、queue はその実行の出力を `logs/review-poller/runs/<id>.log` にも tee し、終了時に ID と出力を読み取る。共有の worker log は従来どおり追記される。
- security と通常の delivery は禁止ツールを強制できる runner で動く。強制できなければ `escalate` に切り替え、そこでも強制できなければ起動しない。
- delivery では `codex exec --json --skip-git-repo-check --model gpt-6-luna -c 'model_reasoning_effort="high"' <prompt>` を証拠の分析専用に使える。起動引数は固定し、空の一時ディレクトリで読み取り専用、承認なし、シェル・アプリ・プラグイン・フック・サブエージェント・Web 検索を無効にして実行する。ユーザー設定の MCP サーバーを読み込まず、再開と要約も行わない。
- `delivery-investigate.ts` が対象 PR の計画と証跡の整合性を検証し、要約を標準入力で渡す。回答は実行ログにだけ残る。正常終了後に台帳と証跡を再確認し、変更のない行に検査日時、証拠のハッシュ、不足項目を `delivery.investigation_check` として記録する。リリースの証明、完了判定、運用依頼、修正 PR の作成はこの分析では行わない。
- Codex 自身の app connector (codex_apps: GitHub・Slack・Gmail など) は ChatGPT アカウントで動き ledger の資格情報経路の外にあるため、Codex の実行には常に `--disable apps` を付ける。GitHub は `gh`、Slack などは設定済みの MCP server を使う。
- Codex は `shell_environment_policy` でコマンドに渡す環境変数を絞ることがある。引き継ぎの判定が worker を見分けられるように、`shellEnv` が `LEDGER_JOB`・`QUEUE_URL`・`QUEUE_ESCALATED` を `-c shell_environment_policy.set.*` で渡す。
- push する job (authored・task・依存更新 bot の PR) には、`accessEnv` が常駐プロセスの `SSH_AUTH_SOCK` を実パスで渡す。macOS では socket のパスがログインごとに変わるため、Codex では `default_permissions` の profile にもその socket の許可を起動引数で足す。authored の job には `GHTKN_APP` として書き込み用のアプリ (`ghtkn_write_app`、未設定なら `<org>/write`) も渡す。
- 新しい runner は adapter を 1 つ追加し、`RUNNERS` に登録する。

## 資格情報 (credential provider)

資格情報は runner 側で解決する。runner に資格情報を渡す方法は次のいずれかで足りる。

- runner 自身のログイン状態を使う (例: このマシンでログイン済みの `claude` CLI)。
- `worker_command` を wrapper script にし、その中で secret manager から値を取得して環境変数として runner に渡す。
- 利用上限に達したときに別アカウントで再試行したい場合も wrapper に書く。

## worker の健全性

GitHub 認証と API 予算はすべての worker に共通する。起動前のログイン検査に失敗した runner は、その runner を使うジョブだけがキューで待機する。診断ログには runner 名が出る。5 分ごとの検査に成功すると、待機中のジョブは次の起動判定から再び対象になる。

実行時の設定不備 (終了コード 78) と利用上限は、判明した provider のジョブだけを保留し、試行回数を返す。`escalate` の runner が利用上限の間、最後の試行は kind 本来の runner で動き、引き継いだ問いは上限が明けるまで待つ。provider が不明な場合は全体を保留する。設定不備の待機時間は `app/src/queue.ts` の `CONFIG_PAUSE_MS` で決まる。

`app/src/worker-health.ts` は worker log (`logs/review-poller/worker.log`) の result 行を読み、3 回連続で失敗すると SQLite の `docs` テーブルの `worker_health` に `failing_since` と `reason` を記録する。dashboard は SSE の `worker` イベントで banner を出し、次の成功で消す。`reason` に runner 自身のエラー文が入るので、それを見て runner 側を直す。

## ローカルの既定構成

このマシンで従来どおり Claude Code を使う場合の設定は次のとおりである。`claude` に一度ログインしておけば、ledger 側の追加設定は不要である。

```toml
worker_command = [
  "/usr/bin/env", "LANG=en_US.UTF-8",
  "claude", "--permission-mode", "auto", "--output-format", "stream-json", "--verbose",
  "-p", "/review-ledger-prs Process the ledger targets exactly once, then exit.",
]
```
