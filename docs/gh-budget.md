# GitHub API の予算を担当ごとに配る

個人 token の REST 上限 (5,000/時) を、この Mac の全担当 (ledger の worker、T3 の delegate、ほかの Claude Code セッション) が共有していた。1 つの担当が `gh` を繰り返すと全員が止まった。

## 仕組み

| 層 | 動作 |
| --- | --- |
| gh wrapper (dotfiles `modules/programs/harness/ai-sandbox.nix`) | 個人 token で叩く呼び出しの前に `bun app/src/gh-budget.ts gate <担当>` を呼ぶ。担当は `LEDGER_AGENT`、無ければ `CLAUDE_CODE_SESSION_ID` |
| `app/src/gh-budget.ts` | 担当ごとに直近 1 時間の呼び出し時刻を `~/.local/state/ledger/gh-budget/<担当>.log` に持つ。`GH_BUDGET_PER_AGENT` (既定 500) 未満なら通す。超えたら exit 75 と、窓が空くまでの秒数を返す |
| 超えた担当 | アカウントの実残量 (REST と GraphQL の少ない方) が `GH_BUDGET_RESERVE` (既定 1000) 以上なら、wrapper はそのまま通す。下回るときだけ止める。待ちが `GH_BUDGET_WAIT_MAX` 秒 (既定 300) 以内なら sleep して続ける。それより長ければ exit 75 で失敗する。ほかの担当は自分の枠で動き続ける |
| 別 token への退避 | 一部の owner の repo は wrapper が GitHub App bot の installation token を発行して使う |
| ledger の queue (`lib/github-budget.ts`) | 残量が reserve (既定 1000) を下回ったら新しい job を起動しない |

担当の識別ができない呼び出し (人の端末操作) は数えない。

## 指標

枠の超過は、残量があって通した呼び出しも含めて SQLite の `gh_budget` テーブルに 1 行ずつ記録する。checkout のルートで実行する。`app/src/lib/paths.ts` が、常駐中の serve と同じ DB の置き場所を返す（[置き場所の決まり方](state-directory.md)）。

```sh
sqlite3 "$(bun app/src/lib/paths.ts)/review-factory.db" "select substr(at, 1, 13), data ->> '$.agent', count(*) from gh_budget group by 1, 2"
```
