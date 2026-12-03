# claude の認証（setup-token）

ledger は、claude を起動するすべての経路を `scripts/claude-auth.sh` に通す。対象は queue の worker、wait-nudge の再開、tasks の sync、auto-decide、daily-retro である。

この script は、起動の直前に次のコマンドで env.age を復号する。

```sh
age -d -i ~/.config/secrets/age-se.txt ~/.config/secrets/env.age
```

復号した中から `CLAUDE_CODE_OAUTH_TOKEN=` の行だけを取り出し、子の環境に渡す。平文は、ファイル・ログ・引数に残さない。env.age と age-se.txt は dotfiles の仕組みである（docs/operations.md §2.6、docs/solutions/secrets/age-secure-enclave.md）。

利用者が Mac の ledger の checkout で実行するコマンドは、次の 1 行である。

```sh
scripts/set-claude-token.sh
```

この script の動き：
1. `claude setup-token` を実行する。
2. 利用者が貼った token を受け取る。
3. env.age を復号し、行を足して、暗号化し直す。既存の `CLAUDE_CODE_OAUTH_TOKEN` の行は置き換える。
4. 発行日 `CLAUDE_CODE_OAUTH_TOKEN_ISSUED_AT` の行も書く。
5. 平文はパイプとシェル変数だけを通る。一時ファイルには置かない。
6. 書き換える前の env.age（暗号化したまま）を env.age.bak に残す。

token が無いときの扱い：
- worker は起動しない（終了コード 78）。対話ログインには戻らない。
- `app/src/claude-token.ts` が、人の番として GitHub の通知 Issue（`decide-gh` の notice、key `claude-token`）に手順を出す。

ほかに通知するのは、次の 2 つの場合である。
- token が拒否されたとき。auth-watch が認証の失敗の連続を検出する。
- 期限（発行日から約 1 年）まで 30 日を切ったとき。発行日の行が無いときは、期限を判定しない。

同じ通知は、6 時間に 1 回までにする。token が正常に戻ったら、通知 Issue を閉じる。
