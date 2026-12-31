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

### 残量と制限の件数

SQLite の `gh_rate_hourly` テーブルに、UTC の 1 時間ごとに 1 行を記録する (`app/src/lib/gh-rate.ts`)。

| 列 | 内容 |
| --- | --- |
| `core_min`・`graphql_min` | REST と GraphQL の残量の最小値。serve が最短 60 秒おきに読む `rate_limit` の値から求める。serve が止まっていた時間は NULL か、行がない |
| `http_403`・`http_429` | rate limit で拒否された呼び出しの件数。権限不足の 403 は数えない |
| `other` | HTTP status を伴わない rate limit の拒否 (主に GraphQL) の件数 |

件数の対象は、ledger 自身が共通の `exec` で実行した `gh` と、worker のログに残った `gh` のエラー行である。App の token を使った呼び出しも含む。ledger の外のセッションや人の端末で起きた拒否は数えない。残量は token 全体の値なので、それらの消費も反映する。

```sh
sqlite3 -header "$(bun app/src/lib/paths.ts)/review-factory.db" "select * from gh_rate_hourly order by hour desc limit 24"
```

### 担当ごとの枠の超過

枠の超過は、残量があって通した呼び出しも含めて SQLite の `gh_budget` テーブルに 1 行ずつ記録する。checkout のルートで実行する。`app/src/lib/paths.ts` が、常駐中の serve と同じ DB の置き場所を返す（[置き場所の決まり方](state-directory.md)）。

```sh
sqlite3 "$(bun app/src/lib/paths.ts)/review-factory.db" "select substr(at, 1, 13), data ->> '$.agent', count(*) from gh_budget group by 1, 2"
```
