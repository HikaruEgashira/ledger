# GitHub API の予算を担当ごとに配る

個人 token の REST 上限 (5,000/時) を、この Mac の全担当 (ledger の worker、T3 の delegate、ほかの Claude Code セッション) が共有していた。1 つの担当が `gh` を繰り返すと全員が止まった ([gh-intel/hikaevi#1412](https://github.com/gh-intel/hikaevi/issues/1412))。

## 仕組み

| 層 | 動作 |
| --- | --- |
| gh wrapper (dotfiles `modules/programs/harness/ai-sandbox.nix`) | 個人 token で叩く呼び出しの前に `bun app/src/gh-budget.ts gate <担当>` を呼ぶ。担当は `LEDGER_AGENT`、無ければ `CLAUDE_CODE_SESSION_ID` |
| `app/src/gh-budget.ts` | 担当ごとに直近 1 時間の呼び出し時刻を `~/.local/state/ledger/gh-budget/<担当>.log` に持つ。`GH_BUDGET_PER_AGENT` (既定 500) 未満なら通す。超えたら exit 75 と、窓が空くまでの秒数を返す |
| 超えた担当 | 待ちが `GH_BUDGET_WAIT_MAX` 秒 (既定 300) 以内なら sleep して続ける。それより長ければ exit 75 で失敗する。ほかの担当は自分の枠で動き続ける |
| 別 token への退避 | HikaruEgashira・plenoai の repo は wrapper が hikaevi[bot] の installation token を発行して使う。この呼び出しは個人の上限を使わないため数えない |
| ledger の queue (`lib/github-budget.ts`) | 残量が reserve (既定 1000) を下回ったら新しい job を起動しない |

担当の識別ができない呼び出し (人の端末操作) は数えない。

## 指標

予算超過は `logs/gh-budget.jsonl` に 1 行ずつ記録する。

```sh
jq -r '[.at[:13], .agent] | @tsv' logs/gh-budget.jsonl | sort | uniq -c
```
