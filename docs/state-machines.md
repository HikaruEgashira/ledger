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

- status は保存された遷移ではありません。同期のたびに `packages/core/src/authored.ts` の `classify` が reason を決め、`ball` が status に写します。
- job になるのは draft 以外の `mine_changes_requested` で、人の判断待ちでも parked でもないものです。
- 人の判断待ちと parked は head に結び付いており、push すると外れます。
