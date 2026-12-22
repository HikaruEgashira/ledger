# 状態遷移の一覧

台帳が扱う項目の状態と遷移です。図はすべて `app/src/diagrams/` から d3 で生成します。各辺の `detail` に遷移を起こすコードを書いています。

## 台帳全体

![台帳全体の状態遷移](images/ledger-state-machine.svg)

- 業務ツールのタスクは ball で状態を持ちます。`app/src/tasks.ts` が定義しています。
- タスクが PR のレビューを求めると、PR はレビュー行として台帳に入ります。レビューが決着すると、タスクは `mine` に戻ります。
- タスク、レビュー行、自分が作者の PR は queue の job として実行されます。最後の試行と worker からの引き継ぎは escalate runner が受けます。

## レビュー行

[レビュー行の状態遷移](review-state-machine.md) を参照してください。

## 自分が作者の PR

![自分が作者の PR](images/authored-state-machine.svg)

- 同期のたびに `packages/core/src/authored.ts` の `classify` が reason を決め、`ball` が 3 つの status のどれかに写します。図はそれを自分の番と相手の番の 2 つにまとめています。
- 自分の番は `mine_changes_requested`、相手の番は `mine_review_requested` と `mine_ready_to_merge` です。
- 待ちは park と人の判断待ちをまとめたものです。どちらも head に結び付いていて、push や reviewer の反応、HOLD 以外の回答で job に戻ります。

## 用語

- **ball**: 次に動く側です。`app/src/tasks.ts` の定義では、タスクは次のどれかを取ります。
  - `triage`: worker が先に分類する新しい動き
  - `mine`: agent が動く
  - `theirs`: `follow_up_at` まで相手を待つ
  - `human`: 人の判断待ち
  - `done`: 完了
- **park**: 自分が作者の PR を、人に聞かずに自分の番から外す操作です。GitHub 上は作者の番に見えるが、次の一手が承認・base の修正・別 PR の apply など他にあるときに使います。`park <URL> --note "<何を待つか>"` がその時点の head と activityKey を記録し、どちらかが変わるか、人がコメントするか、再確認の期限（2 日。変化が無いまま park し直すたびに倍、最大 16 倍）が来ると外れて job に戻ります。人が選んだ HOLD には期限がありません。agent 自身のコメントでは外れません。実装は `app/src/authored-prs.ts` の `park` と `isParked` です。
- **人の判断待ち**: agent が決められない問いを人に出した状態です。自分が作者の PR では `dispatch`、タスクでは ball が `human` です。回答は画面か GitHub の通知 Issue で受け、HOLD 以外の回答で job に戻り、HOLD は park になります。PR では push すると外れます。conflict の PR は人の判断待ちにしません。
- **escalateStuck**: 自分が作者の PR の job が同じ head で試行を使い切ったとき、人の判断待ちにする処理です。
- **escalate runner**: config `worker_commands.escalate` に置く強いモデルの runner です。job の最後の試行と、worker が引き継いだ問いを受けます。レビューの `escalation` はここで approve か request-changes に決着させます。
- **activityKey**: reason・pending の reviewer・反応済みの reviewer をつないだ値です。新しい push や reviewer の反応を、新しい仕事として見分けるのに使います。
- **job**: queue が worker を起動する単位で、`waiting`・`running`・`done`・`exhausted` を取ります。失敗は 10 分の backoff で再試行し、3 回で `exhausted` になります。別の job が成功すると `exhausted` は `waiting` に戻ります。実装は `packages/core/src/reconcile.ts` と `app/src/queue.ts` です。
