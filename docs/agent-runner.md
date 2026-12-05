# agent runner と資格情報

ledger は常駐する汎用の agent である。モデルの呼び出し、ログイン、token の更新は ledger の責務ではなく、利用者が設定する agent runner の責務とする。ledger と `@hikae/ledger-core` は特定の認証方式 (OAuth など) や特定のホストを知らない。

## port: `worker_command`

`config/config.toml` の `worker_command` が唯一の runner port である。

- 末尾の 2 要素は `-p` と既定のプロンプトである。ledger はこの 2 要素を差し替えて実行する (`app/src/lib/worker.ts` の `oneShot`)。
- `--model`、`--effort`、`--output-format` を受け付ける runner であれば、ledger はバッチ処理用にこれらを上書きする。
- runner は標準出力に stream-json の `{"type":"result","is_error":...}` 行を出す。ledger はこの行だけを見て worker の健全性を判断する。

## 資格情報 (credential provider)

資格情報は runner 側で解決する。ledger は資格情報を読まず、保存せず、更新しない。runner に資格情報を渡す方法は次のいずれかで足りる。

- runner 自身のログイン状態を使う (例: このマシンでログイン済みの `claude` CLI)。
- `worker_command` を wrapper script にし、その中で secret manager から値を取得して環境変数として runner に渡す。
- 利用上限に達したときに別アカウントで再試行したい場合も wrapper に書く。queue はアカウントを切り替えない。

## worker の健全性

`app/src/worker-health.ts` は worker log (`logs/review-poller/worker.log`) の result 行を読み、3 回連続で失敗すると `logs/worker-health.json` に `failing_since` と `reason` を記録する。dashboard は SSE の `worker` イベントで banner を出し、次の成功で消す。失敗の理由 (認証切れ、利用上限、ネットワーク) は区別しない。`reason` に runner 自身のエラー文が入るので、それを見て runner 側を直す。

## ローカルの既定構成

このマシンで従来どおり Claude Code を使う場合の設定は次のとおりである。`claude` に一度ログインしておけば、ledger 側の追加設定は不要である。

```toml
worker_command = [
  "/usr/bin/env", "LANG=en_US.UTF-8",
  "claude", "--permission-mode", "auto", "--output-format", "stream-json", "--verbose",
  "-p", "/review-ledger-prs Process the ledger targets exactly once, then exit.",
]
```
