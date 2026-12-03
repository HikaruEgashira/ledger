# 待ちの宣言での終了を差し戻す

担当 (ledger の worker、T3 の delegate) が「通知を待つ」「CI の完了を待ちます」と書いてターンを終えると、通知で起こされることは無いため作業がそこで止まる ([gh-intel/hikaevi#1411](https://github.com/gh-intel/hikaevi/issues/1411))。`app/src/wait-nudge.ts` がこの終わり方を検出し、1 回だけ作業を続けさせる。

## 判定

次の両方を満たす終わり方を差し戻す。

1. 最後のメッセージの末尾 400 文字が待ちの宣言である (通知を待つ、完了を待ちます、待ちです、waiting for、I'll wait など)。
2. 同じメッセージに DoD の証拠 (PR の URL と CI の状態) が無い。

## 差し戻しの経路

| 経路 | 契機 | 動作 |
| --- | --- | --- |
| ledger の worker (`queue.ts`) | `task`・`authored` の job が終了し、`check` が非 0 (ball が自分のまま) | worker.log の stream-json から同じ session の最後のメッセージを読み、判定に当たれば同じ session を `--resume` で 1 回だけ再開する。attempt は消費しない。2 回目は失敗として扱い、通常の backoff に戻す |
| Claude Code の Stop hook (T3 の delegate を含む) | ターンの終了 | `bun app/src/wait-nudge.ts stop-hook` が判定に当たれば `decision: block` で終了を止める。`stop_hook_active` の間は止めないため、1 回だけである |

git の work tree の外 (`~/Library/Caches` の会話、単発の `claude -p`) で動くセッションには仕上げる PR が無いため、Stop hook は止めない。

Claude Code は、Stop hook が終了を止めるたびに `stop hook problem · ctrl+o to see` (notification key `stop-hook-error`) を表示する。`decision: block`、exit 2、`suppressOutput` のどれでも同じ表示になり、hook の故障ではない。差し戻しが働いた印として読む。

再開の指示は、前面の Bash で `/bin/sleep` を挟んで状態を確かめ、DoD まで続け、PR の URL と CI の状態を書くことである。

## 指標

検出のたびに `logs/wait-declared.jsonl` に 1 行を追記する。`outcome` は `resumed` (差し戻した) か `failed` (再開後も待ちで終わった) である。待ちの宣言での終了の件数 / 日は次で数える。

```sh
jq -r '.at[:10]' logs/wait-declared.jsonl | sort | uniq -c
```
