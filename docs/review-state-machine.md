# レビュー行の状態遷移

`pull_requests` の 1 行（レビュー対象の PR）が取る status と、その遷移をすべて描いたものです。status の定義は `packages/core/src/pr.ts`（`ALL_STATUSES`）にあります。

![レビュー行の状態遷移](review-state-machine.svg)

図は `app/src/diagrams/review-states.ts` から d3 で生成します。遷移を変えたらそこを直して `cd app && bun run diagram` を実行してください。SVG を直接開いて辺にカーソルを当てると、遷移を起こすコードが出ます（README 内の画像表示では出ません）。`ALL_STATUSES` との食い違いと SVG の更新漏れは `app/src/diagrams/diagrams.test.ts` が検出します。

## 補足

- `pre_merge` は `PRE_MERGE`（queued・reviewing・waiting_ci・changes_requested・ready_to_approve・approval_pending_verification・approved・escalation・error）の行をまとめたものです。この中のどの status からでも、invalidate・close・merge の辺が出ます。
- `reviewing` は `ACTIVE_STATUSES` と `PRE_MERGE` に入っていますが、台帳の行に代入するコードはありません。task の表示（`tasks.ts`）で、相手にボールがあるレビューを示すのに使われているだけです。
- `approved`・`approval_pending_verification`・`escalation` は同期（`applyLive`）で再評価しません（`DECIDED`）。invalidate の辺でだけ `queued` に戻ります。`waiting_ci` などそれ以外は、同期のたびに `evaluate` をやり直します。
- `recovering` は諦めの対象外です。インシデントは復旧するまで agent の仕事として残ります。
- `changes_requested` が投稿されるのは、根拠が UNKNOWN mergeability だけの場合（`lazyOnlyChange`）でも、まだ実行中のチェックだけの場合（`pendingCiOnlyChange`）でもありません。そのときは `waiting_ci` になります。
- 自分が作者の PR の status（`mine_ready_to_merge`・`mine_changes_requested`・`mine_review_requested`）は別系統で、`app/src/authored-prs.ts` が扱います。
