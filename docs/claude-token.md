# claude の認証（setup-token）

ledger は、claude を起動するすべての経路を `scripts/claude-auth.sh` に通す。対象は queue の worker、wait-nudge の再開、tasks の sync、auto-decide、daily-retro である。この script は、起動の直前に macOS の Keychain（service `ledger-claude-oauth`）から `claude setup-token` の長期 token を読み、`CLAUDE_CODE_OAUTH_TOKEN` として渡す。値は、そのプロセスの環境変数にだけ置く。plist、config、ログ、引数には残さない。

利用者が Mac で実行するコマンドは、次の 2 行である。2 行目では、対話で token を貼る。

```sh
claude setup-token
security add-generic-password -U -s ledger-claude-oauth -a "$USER" -w
```

token が無いときの扱い：
- worker は起動しない（終了コード 78）。対話ログインには戻らない。
- `app/src/claude-token.ts` が、人の番として GitHub の通知 Issue（`decide-gh` の notice、key `claude-token`）に上の手順を出す。

ほかに通知するのは、次の 2 つの場合である。
- token が拒否されたとき。auth-watch が認証の失敗の連続を検出する。
- 期限（約 1 年）まで 30 日を切ったとき。期限は、Keychain の項目の更新日時から数える。

同じ通知は、6 時間に 1 回までにする。token が正常に戻ったら、通知 Issue を閉じる。
