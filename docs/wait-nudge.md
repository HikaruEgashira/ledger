# 待ちの宣言での終了を差し戻す

担当 (ledger の worker、T3 の delegate) が「通知を待つ」「CI の完了を待ちます」と書いてターンを終えると、作業がそこで止まる。`app/src/wait-nudge.ts` がこの終わり方を検出し、1 回だけ作業を続けさせる。

## 判定

次の両方を満たす終わり方を差し戻す。

1. 最後のメッセージの末尾 400 文字が待ちの宣言である (通知を待つ、完了を待ちます、待ちです、waiting for、I'll wait など)。
2. 同じメッセージに DoD の証拠 (PR の URL と CI の状態) が無い。

## 作業を残した終了

自分の PR とタスクの job は、終了後に check で現在の状態を確かめる。check が「まだ自分の番」と判定し、最後のメッセージが待ちの宣言でもないときは、作業を残した終了として同じ session を 1 回だけ再開する。`WORK_UNFINISHED` をログに残す。強いモデルに引き継いだ run は、その runner が新しく始める。

## 差し戻しの経路

| 経路 | 契機 | 動作 |
| --- | --- | --- |
| ledger の worker (`queue.ts`) | kind 付きの job (review 以外) が非 0 で終了した (ball が自分のまま) | その実行の出力から同じ session の最後のメッセージを読み、判定に当たれば次の起動で同じ session を runner の resume で 1 回だけ再開する。再開は attempt を使わない。2 回目は `failed` として記録し、通常の backoff に戻す |
| Claude Code の Stop hook (T3 の delegate を含む) | ターンの終了 | `bun app/src/wait-nudge.ts stop-hook` が判定に当たれば `decision: block` で終了を止める。止めるのは `stop_hook_active` が立つまでの 1 回だけである |

Stop hook は git の work tree の中で動くセッションを対象とする。

Claude Code は、Stop hook が終了を止めるたびに `stop hook problem · ctrl+o to see` (notification key `stop-hook-error`) を表示する。`decision: block`、exit 2、`suppressOutput` のどれでも同じ表示になる。差し戻しが働いた印として読む。

再開の指示は、sleep を使わず `gh run watch` か Monitor で結果を受け、DoD まで続け、PR の URL と CI の状態を書くことである。

## 指標

検出のたびに SQLite の `wait_declared` テーブルに 1 行を追加する。`outcome` は `resumed` (差し戻した) か `failed` (再開後も待ちで終わった) である。待ちの宣言での終了の件数 / 日は次で数える。checkout のルートで実行する。`app/src/lib/paths.ts` が、常駐中の serve と同じ DB の置き場所を返す（[置き場所の決まり方](state-directory.md)）。

```sh
sqlite3 "$(bun app/src/lib/paths.ts)/review-factory.db" "select substr(at, 1, 10), count(*) from wait_declared group by 1"
```
