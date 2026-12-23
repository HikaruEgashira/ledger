# スケジューリング

ledger は人が書き込む時間帯に合わせて GitHub へのポーリング間隔を変える。`tasks.ts` の `taskTargets` は通常の会話では最後の発言から 10 分待つ。PR を名指ししたレビュー依頼、回答済みの質問、期限が来た follow-up などはこの待ち時間を設けず、worker の起動対象にする。

## ポーリング間隔

- `app/src/lib/cadence.ts` は、同期したスレッドにある人のメッセージを、設定した `timezone`（既定は UTC）の時刻ごとに数える。平日と週末は分けて数え、`task_self_authors` の発言は除く。
- 間隔は「base × ピーク時の頻度 ÷ 現在の時刻の頻度」で決まり、base（`--interval`、既定 60 秒）以上、30 分（`app/src/server.ts` の `MAX_LOOP_MS`）以下に収める。
- 各時刻の頻度は前後の時刻と疑似イベント 1 件でならす。プロファイルは 1 時間ごとに作り直す。
- この間隔に従うのは、authored PR の同期ループ、delivery の照合ループ、security・monitor・merge・deployment・nudge・ログ取り込みを回すループである。静かな時間帯は merge が最大 30 分遅れる。

## 定期ジョブ

`app/src/scheduler.ts` は次のジョブを固定間隔で回す。組み込みジョブの 30 分の期限は独立した監督プロセスが管理し、serve の再起動後も維持する。

| ジョブ | 間隔 |
| --- | --- |
| `direct-sync`、`mention-sync`、`team-poller`、`decide-gh` | 1 分 |
| `request-sync`、`task-sync` | 10 分 |
| `code-sync`（checkout が main なら origin/main へ fast-forward する。コードが進むと serve は再起動する。依存が変わったときは先に `bun install` し、失敗した間は元のコードで動き続ける） | 10 分 |
| `tiers`（成績に応じて作業ごとのモデルを切り替える） | worker が 100 回起動するごと |

`config/config.toml` の `[jobs.<name>]` で `every_seconds`、`at_hour`（`timezone` で毎日その時刻に 1 回）、`every_runs`、`enabled` を上書きできる。

## follow-up のタイマー

相手の対応を待つとき、skill は follow-up を設定する。タイマーが切れると queue がその task をもう一度実行する。worker は `tasks.ts show` の `pr_states`（PR の現在の状態）と、依頼先のチケットや doc を読む。PR のレビュー待ちは状態の確認にとどめる。それ以外の依頼が残っていれば相手に状況を尋ね、済んでいれば task を `done` にする。

自分の依頼だけで返信がない Slack スレッドは、取り込み時から相手待ち（`theirs`）になり、2 日後のタイマーまで worker は起動しない。

- 既定: Asia/Tokyo で 2 営業日後。期限が示されていればそれより前。
- 相手から返信がなく、同じ活動記録のまま待ちを再登録すると、次の確認までの最短間隔は 4、8、16、32 日と延びる。
- 担当チケットでは、前提を満たす手順をその回ですべて進める。同じ場所に書き込む手順は順番に実行する。
- 自分側の CI・apply・merge を待つ場合は `record --ball theirs --wait-for ci|apply|merge` に `--follow-up` で完了見込み時刻（不明なら 1 時間後）を指定する。相手待ちの間隔延長は適用されない。リンク先 PR の状態は再実行時に `show` で確認する。

営業日はエージェントが判断する。
