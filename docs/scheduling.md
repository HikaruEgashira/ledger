# スケジューリング

ledger は人が書き込む時間帯に合わせて GitHub へのポーリング間隔を変える。`tasks.ts` の `taskTargets` は通常の会話では最後の発言から 1 分待つ。通常の取り込みは既定で 4 分間隔で、待ち時間は取り込み前に経過した分も含む。PR を名指ししたレビュー依頼、回答済みの質問、期限が来た follow-up などはこの待ち時間を設けず、worker の起動対象にする。

## ポーリング間隔

- `app/src/lib/cadence.ts` は、同期したスレッドにある人のメッセージを、設定した `timezone`（既定は UTC）の時刻ごとに数える。平日と週末は分けて数え、`task_self_authors` の発言は除く。
- 間隔は「base × ピーク時の頻度 ÷ 現在の時刻の頻度」で決まり、base（`--interval`、既定 60 秒）以上、5 分（`app/src/server.ts` の `MAX_LOOP_MS`）以下に収める。base 自体も上限を超えない。
- 各時刻の頻度は前後の時刻と疑似イベント 1 件でならす。プロファイルは 1 時間ごとに作り直す。
- この間隔に従うのは、authored PR の同期ループ、delivery の照合ループ、security・monitor・merge・deployment・ログ取り込みを回すループである。monitor は台帳の merge commit と GitHub の MERGED 記録が一致した配信追跡中の PR を再取得しない。リリース結果は delivery が引き続き照合する。間隔は次の巡回までの待ち時間で、処理時間や取得障害、起動枠の待ち時間は含まない。
- monitor は CI が pending の PR、同期が古い PR の順に 25 件ずつ取得し、そのつど台帳とキャッシュへ保存する。障害や再起動で途切れても取得済みの結果は残り、次の巡回は同期が古い PR から続ける。

## 定期ジョブ

`app/src/scheduler.ts` は次のジョブを固定間隔で回す。組み込みジョブの 30 分の期限は独立した監督プロセスが管理し、serve の再起動後も維持する。

| ジョブ | 間隔 |
| --- | --- |
| `direct-sync`、`mention-sync`、`team-poller`、`decide-gh` | 1 分 |
| `task-sync` | 4 分 |
| `issue-sync`（GitHub Issue を指す task を、Issue の close に合わせて agent なしで `done` にする。connector のない source の未完了 task も `logs/review-issue-sync.error.log` に出す） | 10 分 |
| `request-sync`（レビュー依頼の全件検索。台帳の同期は monitor と同じ処理とキャッシュを使う） | 10 分 |
| `code-sync`（checkout が main なら origin/main へ fast-forward する。コードが進むと serve は再起動する。依存が変わったときは先に `bun install` し、失敗した間は元のコードで動き続ける。git の checkout ではない配置では何もしないため、launchd で常駐する serve には働かない） | 10 分 |
| `dream`（夜に 1 回、実行履歴を振り返って起動ポリシーを更新し、詰まりを復旧して原因を直す） | 1 時間ごとに実行可否を確認 |

`scripts/install-launchd.sh` で常駐させた serve は、root 所有の copy から動く。copy には `.git` がなく serve からも書き換えられないため、`code-sync` による自動更新は働かず、ログに `not_a_checkout` と残る。コードと `config/config.toml` の変更は、checkout を更新して `scripts/install-launchd.sh` を再実行すると反映される（[手順](state-directory.md#launchd-での常駐)）。

`config/config.toml` の `[jobs.<name>]` で `every_seconds`、`at_hour`（`timezone` で毎日その時刻に 1 回）、`every_runs`、`enabled` を上書きできる。

`issue-sync` は `task-sync` を無効にしても動く。返信義務、レビュー待ち、`wait_for`、未処理の回答が残る task は閉じず、理由をログに出す。Issue の状態を読めないときも閉じない。connector のない source の未完了 task は Dashboard のカードにエラーとして表示し、doctor の `scan` は `task_source_missing` として報告する。

チケット（Jira など `record: true` の source）の完了は `task-sync` が拾う。収集の検索は未完了のチケットだけを返すため、台帳で未完了の全チケットのキーを毎回照会し、完了していた task を `upsert --ended` で `done` にする。閉じない条件は `issue-sync` と同じで、理由は `logs/review-task-sync.error.log` に出る。

### 同期の間引き

`mention-sync` と `task-sync` はモデルを起動する。runner が利用上限の間は起動を見送り、同期中に上限へ達したときはその runner の job も止める。受信箱が変わらない回が続くと間隔を倍に延ばし（`mention` は最大 15 分、`task-sync` は最大 30 分）、変化があれば元の間隔に戻す。

収集は connector の `collect.ts`（`skills/sources/<name>/collect.ts`）が受け持つ。Codex にログイン済みの MCP 接続を `codex app-server` 経由で呼び、全ページと新しいスレッドを読む。対象外の scope と取り込み済みのメッセージは、スレッドを読む前に除く。モデルに渡すのは新しい会話だけで、要不要の判断と件名・要約を任せる。答えが返らなかった会話は、本文の1行目を件名にして取り込む。取得済みの範囲は、その source を最後まで読めた回だけ進み、読めなかった source は次回に同じ範囲を読み直す。モデルは `worker_commands.sync`（未設定なら `batch`）で決まり、`sync_mention`・`sync_main`・`sync_keyword` で phase ごとに変えられる。軽いモデルで足りる。

`collect.ts` のない connector と、Codex 以外の runner では、worker が `skills/sync-tasks/SKILL.md` に沿って自分で集める。このとき取得済みの範囲が進むのは、`upsert --collected` の申告に加えて、実行ログに MCP 呼び出しの成功が残っている source だけである。

見送った理由はログの `TASK_SYNC_HELD` に出る。

### dreaming

[Dream-RSI](https://www.dream-rsi.com/) の考え方に沿い、実行履歴の再生で起動ポリシーを選び直す。`dream_repo` を設定すると有効になり、`timezone` の `dream_hour`（既定 2 時）から 5 時間の間に 1 回動く。利用上限やスリープで逃した回は、その時間内に取り戻す。runner は `worker_commands.dream`（なければ `escalate`）で、手順は `skills/dream/SKILL.md` にある。

1. **履歴**: `runs` テーブルの起動と終了を 1 日ずつの世界に分ける。モデルの振り分け（`tier_learned`）は `dream_repo` の有無によらず、このジョブが毎時更新する。
2. **再生**: agent が起動ポリシー（`debounceMs`・`unchangedMs`・`burstRunsPerUrl`・`burstWindowMs` を kind ごと）の案を `dream.ts propose` に渡すと、`app/src/lib/replay.ts` が履歴を再生して採点する。worker は起動しない。点数は、片付いた件数から起動回数と遅れの費用を引いた値である。
3. **配備**: `dream.ts` が全案を採点し直し、現行を含めて最も高いものを `run_policy` に書く。片付く件数が減る案は採らない。次の起動判定から効く。`config.toml` に書いた値は固定で、学習では変わらない。

履歴にない起動の結果は分からないため、再生で分かるのは無駄な起動を減らす効果までである。レビューが片付いたかは「正常終了し、同じ入力で再起動されなかった」ことで近似する。

ポリシーで直らない原因は次のように扱う。

- 復旧は doctor の手順で行う。コードの修正は使い捨ての clone に commit する。
- 公開は `dream.ts` が行う。社内の名前・ID・個人のパスの走査、typecheck、テストを通った変更だけを PR にし、auto-merge を設定する。走査対象は差分の追加行と commit message で、org・`internal_terms`・台帳にある repository 名や人の名前と照合する。
- 結果と集計は `dreams` テーブルに残り、次の dream が前回の効果を確かめる。`bun app/src/dream.ts digest` で集計だけを見られる。
- マージした変更は、インストール済みの serve には `scripts/install-launchd.sh` の再実行で届く。

## follow-up のタイマー

相手の対応を待つとき、skill は follow-up を設定する。タイマーが切れると queue がその task をもう一度実行する。worker は `tasks.ts show` の `pr_states`（PR の現在の状態）と、依頼先のチケットや doc を読む。PR のレビュー待ちは状態の確認にとどめる。それ以外の依頼が残っていれば相手に状況を尋ね、済んでいれば task を `done` にする。

自分の依頼だけで返信がない Slack スレッドは、取り込み時から相手待ち（`theirs`）になり、2 日後のタイマーまで worker は起動しない。

- 既定: Asia/Tokyo で 2 営業日後。期限が示されていればそれより前。
- 相手から返信がなく、同じ活動記録のまま待ちを再登録すると、次の確認までの最短間隔は 4、8、16、32 日と延びる。
- 担当チケットでは、前提を満たす手順をその回ですべて進める。同じ場所に書き込む手順は順番に実行する。
- 自分側の CI・apply・merge を待つ場合は `record --ball theirs --wait-for ci|apply|merge` に `--follow-up` で完了見込み時刻（不明なら 1 時間後）を指定する。相手待ちの間隔延長は適用されない。リンク先 PR の状態は再実行時に `show` で確認する。

営業日はエージェントが判断する。
