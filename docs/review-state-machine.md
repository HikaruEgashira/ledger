# レビュー行の状態遷移

`pull_requests` の 1 行（レビュー対象の PR）が取る status と、その遷移をすべて描いたものです。status の定義は `packages/core/src/pr.ts`（`ALL_STATUSES`）にあります。図の各辺には、遷移を起こすコードを付記しています。

```mermaid
stateDiagram-v2
  direction TB

  [*] --> candidate: poller が取り込む（core.ts newRow）
  [*] --> queued: webhook の review_requested・scope（review.ts）<br>task worker の引き渡し（task-reviews.ts）

  candidate --> queued: judge relevant（pr.ts judge）
  candidate --> dismissed: judge dismissed
  dismissed --> queued: judge relevant をやり直す（commands.ts judge）

  state pre_merge {
    queued --> ready_to_approve: evaluate = approve
    queued --> waiting_ci: evaluate = wait_ci<br>（CI pending・UNKNOWN mergeability だけが残る）
    queued --> changes_requested: request-changes を投稿
    queued --> human_required: dispatch（commands.ts）
    queued --> queued: evaluate = review（証拠なし・古い・draft 等）

    waiting_ci --> ready_to_approve: CI が green になり再評価
    waiting_ci --> queued: CI が完了・失敗（CI_INVALIDATED_DECISION）

    ready_to_approve --> approval_pending_verification: approve を投稿
    ready_to_approve --> approved: 承認済みを live で確認
    approval_pending_verification --> approved: 承認後のスレッドと live 状態を確認

    error --> queued: 次の同期で再評価
    queued --> error: 同期・GitHub 書き込みの失敗
    changes_requested --> error
    approval_pending_verification --> error
  }

  pre_merge --> queued: head・base の更新、draft 化、PR 更新、新しい pending CI<br>再依頼、オーナーの回答（invalidate）
  pre_merge --> closed: merge されずに close
  pre_merge --> merged_waiting_release: merge を検知
  closed --> queued: reopen・再依頼（REOPENED / REQUESTED）

  merged_waiting_release --> release_in_progress: deploy が merge を含む（review.ts）
  merged_waiting_release --> delivery_abandoned: 承認済みの delivery plan なしで merge<br>release workflow が存在しない
  release_in_progress --> post_release_monitoring: release 成功
  release_in_progress --> recovering: release 失敗
  merged_waiting_release --> completed: deploy 成功が merge を含む（review.ts completeRelease）
  release_in_progress --> completed: deploy 成功が merge を含む・RELEASE_TIMEOUT 経過
  post_release_monitoring --> recovering: 劣化を観測
  recovering --> recovered_monitoring: 復旧
  post_release_monitoring --> completed: 証跡がそろう（deliveryctl.ts）
  recovered_monitoring --> completed: 証跡がそろう
  release_in_progress --> delivery_abandoned: merge から 3 日を過ぎて諦める
  post_release_monitoring --> delivery_abandoned: merge から 3 日を過ぎて諦める

  completed --> [*]
  closed --> [*]
  dismissed --> [*]
  delivery_abandoned --> [*]
```

## 補足

- `pre_merge` は `PRE_MERGE`（queued・reviewing・waiting_ci・changes_requested・ready_to_approve・approval_pending_verification・approved・human_required・error）の行をまとめたものです。この中のどの status からでも、invalidate・close・merge の辺が出ます。
- `reviewing` は `ACTIVE_STATUSES` と `PRE_MERGE` に入っていますが、台帳の行に代入するコードはありません。task の表示（`tasks.ts`）で、相手にボールがあるレビューを示すのに使われているだけです。
- `approved`・`approval_pending_verification`・`human_required` は同期（`applyLive`）で再評価しません（`DECIDED`）。invalidate の辺でだけ `queued` に戻ります。`waiting_ci` などそれ以外は、同期のたびに `evaluate` をやり直します。
- `recovering` は諦めの対象外です。インシデントは復旧するまで agent の仕事として残ります。
- `changes_requested` が投稿されるのは、根拠が UNKNOWN mergeability だけの場合（`lazyOnlyChange`）でも、まだ実行中のチェックだけの場合（`pendingCiOnlyChange`）でもありません。そのときは `waiting_ci` になります。
- 自分が作者の PR の status（`mine_ready_to_merge`・`mine_changes_requested`・`mine_review_requested`）は別系統で、`app/src/authored-prs.ts` が扱います。
