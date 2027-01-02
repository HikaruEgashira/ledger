# 状態遷移の一覧

台帳が扱う項目の状態と遷移です。図はすべて `app/src/diagrams/` から d3 で生成します。各辺の `detail` に遷移を起こすコードを書いています。

## 台帳全体

![台帳全体の状態遷移](images/ledger-state-machine.svg)

- 業務ツールのタスクは ball で状態を持ちます。`app/src/tasks.ts` が定義しています。
- タスクが PR のレビューを求めると、PR はレビュー行として台帳に入ります。全 PR の承認または修正要求を現在のコミットで確認するか、各 PR がマージまたはクローズされると、引用のある依頼は `mine` に戻ります。未登録・CI 待ち・確認前の判断・エラーは `theirs` のまま追跡します。エラーは全体同期か調査ジョブが扱います。
- `show` の版は主タスクと関連タスクの作業状態から計算します。同期時刻だけの変更は含めません。書き込み後は再取得した版を使います。
- 主タスクの `check --seen` は、読み直した期限到来済みの質問を関連タスクも含めて 1 回進めます。終了時の `--verify-only` は回数を変えません。担当が確認した後は、新着・回答がなければ同期で再確認の間隔を 2、4、8、最長 16 日に延ばし、質問を維持します。返信やレビューの義務は引き続き追跡します。
- レビュー待ちは `review_pending` で保持します。旧行は `theirs` と `reviews` から判定します。関連タスクの質問はその ID で回答し、主タスクの担当が結果を関連側に記録します。レビュー待ち、関連側の未処理の判断、返信義務が残る間は主タスクを終了できません。
- タスク、レビュー行、自分が作者の PR は queue の job として実行されます。最後の試行と worker からの引き継ぎは escalate runner が受けます。

## レビュー行

[レビュー行の状態遷移](review-state-machine.md) を参照してください。

## 自分が作者の PR

![自分が作者の PR](images/authored-state-machine.svg)

- 同期のたびに `packages/core/src/authored.ts` の `classify` が reason を決め、`ball` が 3 つの status のどれかに写します。差分ゼロの非 draft PR は `toRow` が自分の番に戻します。担当は元の変更がすべて取り込まれたことを確認できるまで PR を開いたままにします。
- `suppress-ci` は原因を確認した失敗の head・検査名・実行 ID と理由を保存します。同じ head の別の失敗や再実行は再分類し、マージ判定には抑制前の結果を使います。旧形式は本人の判断と自動抑制を区別できないため、元の head に限り維持します。
- 自分の番は `mine_changes_requested`、相手の番は `mine_review_requested` と `mine_ready_to_merge` です。
- 人の Hold は head の変更か、作者以外の人の新しいコメント・レビューで解除します。CI や依頼先の変更、時間の経過だけでは解除しません。自動 park は作業状態の変更や期限でも解除し、質問は回答で処理します。GitHub の時刻は秒精度なので、同じ秒は待ち開始時の記録にない応答 ID を新着とします。ID の記録がない旧行では時刻だけで前後を判別できないため、待ちを維持します。
- `Close PR` は `authored_auto_merge_app` の設定時に表示します。人の回答と未完了の操作を同時に保存し、書き込みロックを解放してから GitHub の状態を確認します。中断時は次の同期で再照合します。

## 用語

- **ball**: 次に動く側です。`app/src/tasks.ts` の定義では、タスクは次のどれかを取ります。
  - `triage`: worker が先に分類する新しい動き
  - `mine`: agent が動く
  - `theirs`: `follow_up_at` まで相手を待つ
  - `human`: 人の判断待ち
  - `done`: 完了
- **park**: 自分が作者の PR を、人に聞かずに自分の番から外す操作です。GitHub 上は作者の番に見えるが、次の一手が承認・base の修正・別 PR の apply など他にあるときに使います。`park <URL> --note "<何を待つか>"` がその時点の head と activityKey を記録し、どちらかが変わるか、人がコメントするか、再確認の期限（2 日。変化が無いまま park し直すたびに倍、最大 16 倍）が来ると外れて job に戻ります。人が選んだ HOLD には期限がありません。実装は `app/src/authored-prs.ts` の `park` と `isParked` です。
- **人の判断待ち**: agent が決められない問いを人に出した状態です。自分が作者の PR では `dispatch`、タスクでは ball が `human` です。回答は画面か GitHub の通知 Issue で受け、HOLD 以外の回答で job に戻り、HOLD は park になります。PR では push すると外れます。conflict の PR は人の判断待ちにしません。
- 自分が作者の PR で試行を使い切ると、queue は `AUTHORED_RETRIES_FAILED` を記録します。`exhausted` の job はアラートと doctor の診断対象です。人への質問は `dispatch` で `gate` を通します。
- **escalate runner**: config `worker_commands.escalate` に置く強いモデルの runner です。job の最後の試行と、worker が引き継いだ問いを受けます。利用上限に達している間、最後の試行は kind 本来の runner で動き、引き継いだ問いは上限が明けるまで待ちます。引き継ぎの後に作者が返信したレビューは、kind 本来の runner が読み直します。レビューの `escalation` はここで approve か request-changes に決着させます。
- **activityKey**: reason・差分ゼロの印・pending の reviewer・反応済みの reviewer・未抑制の CI 失敗の実行 ID をつないだ値です。人の HOLD は activityKey や期限では解除せず、新しい head か、保留後の作者以外の人のコメント・レビューで再開します。bot とコメントのない承認は反応に含めません。新しい push や reviewer の反応を、新しい仕事として見分けるのに使います。
- **job**: queue が worker を起動する単位で、`waiting`・`running`・`done`・`exhausted` を取ります。失敗は 10 分の backoff で再試行し、3 回で `exhausted` になります。別の job が成功すると、復旧条件と再開上限を満たす job が `waiting` に戻ります。正常終了しても判定が残らなかった依頼レビューは再開対象です。実装は `packages/core/src/reconcile.ts` と `app/src/queue.ts` です。
