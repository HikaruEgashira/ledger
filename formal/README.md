# formal

Lean 4 によるタスク状態機械の形式検証です。仕様と定理の対応、公平性の仮定、範囲は
[docs/formal-verification.md](../docs/formal-verification.md) にあります。`./check.sh` が全体を 1 コマンドで確かめます。

検証の対象になっているコードと、モデルが最後にコードと一致すると確かめた sync commit は
[coverage.json](coverage.json) が正本です。`check.sh` の最後に `conformance/check-coverage.mjs` が、列挙したシンボルがコードと
Lean にまだあるかと、sync commit が存在するかを確かめます。コードを変えたら、対象に入るかをここで判断し、モデルを更新して
`./check.sh` が通ったら `sync.ledger` を進めます。新しい経路が同じラベルやフィールドを書く場合も対象です。

