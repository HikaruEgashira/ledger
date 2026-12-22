# スケジューリング

ledger は人が書き込む時間帯に合わせて GitHub へのポーリング間隔を変え、メンションからの worker 起動は常に即時に行う。

## ポーリング間隔

- `app/src/lib/cadence.ts` は、同期したスレッドにある人のメッセージを、設定した `timezone`（既定は UTC）の時刻ごとに数える。平日と週末は分けて数え、`task_self_authors` の発言は除く。
- 間隔は「base × ピーク時の頻度 ÷ 現在の時刻の頻度」で決まり、base（`--interval`、既定 60 秒）以上、30 分（`app/src/server.ts` の `MAX_LOOP_MS`）以下に収める。
- 各時刻の頻度は前後の時刻と疑似イベント 1 件でならす。プロファイルは 1 時間ごとに作り直す。
- この間隔に従うのは、authored PR の同期ループと、security・monitor・merge・deployment・delivery・nudge・ログ取り込みを回すループである。静かな時間帯は merge が最大 30 分遅れる。

## 定期ジョブ

`app/src/scheduler.ts` は次のジョブを固定間隔で回す。

| ジョブ | 間隔 |
| --- | --- |
| `direct-sync`、`mention-sync`、`team-poller`、`decide-gh` | 1 分 |
| `request-sync`、`task-sync` | 10 分 |
| `code-sync`（checkout が main なら origin/main へ fast-forward する。コードが進むと serve は再起動する） | 10 分 |
| `retro` | worker が 100 回起動するごと |

`config/config.toml` の `[jobs.<name>]` で `every_seconds`、`at_hour`（`timezone` で毎日その時刻に 1 回）、`every_runs`、`enabled` を上書きできる。

## follow-up のタイマー

相手の対応を待つとき、skill は follow-up を設定する。タイマーが切れると queue がその task をもう一度実行する。worker は `tasks.ts show` の `pr_states`（PR の現在の状態）と、依頼先のチケットや doc を読む。依頼が残っていれば相手に状況を尋ね、済んでいれば task を `done` にする。

自分の依頼だけで返信がない Slack スレッドは、取り込み時から相手待ち（`theirs`）になり、2 日後のタイマーまで worker は起動しない。

- 既定: Asia/Tokyo で 2 営業日後。期限が示されていればそれより前。
- 作業の途中で止まったとき、非公開チャンネルに下書きしたとき、認証が切れたとき: 翌営業日 10:00 JST。
- CI や apply の結果を待つとき: 1 時間後。

営業日はエージェントが判断する。
