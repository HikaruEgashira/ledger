# レビュー行の状態遷移

`pull_requests` の 1 行が取る status と、その遷移です。status の定義は `packages/core/src/pr.ts` の `ALL_STATUSES` にあります。台帳全体と自分が作者の PR は [状態遷移の一覧](state-machines.md) にあります。

![レビュー行の状態遷移](review-state-machine.svg)

図は `app/src/diagrams/review-states.ts` から d3 で生成します。各辺の `detail` に、遷移を起こすコードを書いています。遷移を変えたらそこを直して `cd app && bun run diagram` を実行してください。`ALL_STATUSES` との食い違いと SVG の更新漏れは `app/src/diagrams/diagrams.test.ts` が検出します。

## 本人の URL 指定

組織内の同一 URL が open なら、依頼の世代を進めて判定・証跡の参照を無効にします。draft では ready まで依頼を保持します。元の登録情報・担当判定・投稿履歴は保持します。同じ依頼日時の再送や古い依頼は無視します。日時がないとき、担当外判定後を除き、同じ理由の有効な依頼は重複とみなします。

| 受け付け前 | 新しい依頼の扱い |
| --- | --- |
| 未登録・`candidate` | `candidate` で担当判定 |
| `dismissed` | 判定後の依頼だけ `candidate` に戻す |
| `queued` | 未判定なら担当判定、判定済みならレビュー |
| `reviewing`・`waiting_ci`・`ready_to_approve` | 再評価のため queued に戻す。CI・承認条件は維持 |
| `changes_requested`・`escalation` | 再依頼として `queued` に戻す |
| `approval_pending_verification`・`error` | 依頼を記録し、未確定の書き込みは照合を優先 |
| `approved`・`closed` | 現在 open なら再評価。現在も終了済みなら変更なし |
| `completed`・`delivery_abandoned` | 変更なし |
| `merged_waiting_release`・`release_in_progress`・`post_release_monitoring`・`recovering`・`recovered_monitoring` | 変更なし |

承認済みの同じ head でも、新しい依頼には現在の世代の証跡が必要です。既存の承認は再投稿しません。全ゲートを通過した後、同一 head の本人の承認 ID を現在の base・証跡・依頼世代・リリース計画に結び付けます。base だけが進んだ場合も再検証します。マージ直前に承認 ID・head・更新時刻と他者の変更要求を再確認します。デプロイの CI 待ち判定は世代・head・base・証跡ダイジェストを照合します。世代のない既存行と証跡は世代 0 です。

## 補足

- 本人がレビューを依頼した正確な URL は `intakectl add --source user` で `candidate` を作成し、同じ処理で `applyLive` を実行します。担当外の行では判定と前回の本人依頼より新しい依頼に限り、同じ URL の open を再検証し、理由と時刻を記録して `candidate` に戻します。
- 同期の `applyLive` は、`approved`・`approval_pending_verification`・`escalation` 以外の open の行で `evaluate` をやり直し、結果に対応する status を代入します。`candidate` も対象なので、judge の前に同期されると `queued` などに進みます。judge は `relevance` のない `queued` も受け付けます。
- `approve` と `request-changes` は status ではなく `evaluate` の結果を見ます。投稿や確認に失敗するとどの行も `error` になり、全体同期は一時障害を再試行し、中断した取り下げは GitHub で対象のレビューとコミットを読み取って照合します。同じ ID・URL・コミットの DISMISSED は取り下げ済み、CHANGES_REQUESTED は未実行として通常の評価に戻します。merge・close は照合より先に反映します。リポジトリを解決できない行は次回も再試行し、後続行を同期します。連続して失敗した行は調査対象にもなります。結果を確認できなければ再投稿せず、未復旧の `error` を原因ごとに調査します。調査終了後も残るエラーには通常の再試行間隔と回数上限を適用します。
- `evaluate` が付ける `reviewing`・`changes_requested`・`ready_to_approve` は推奨で、GitHub への投稿を意味しません。答える義務のある行（依頼元を問わない有効な必須の依頼と `owned` の scope）は、現在の head・base に対する本人の結論を GitHub で確認できるまでキューの対象です（`queue.ts` の `owesVerdict`）。投稿の失敗や根拠の消えた変更依頼は、通常の再試行間隔と回数上限でやり直します。`waiting_ci` は CI の失敗が確定したときに対象へ戻ります。
- CI 未完了だけならキューは起動を一定時間保留します。失敗が確定した依頼では他の検査が未完了でもレビューを開始し、失敗に対する修正を求めます。未完了の間は承認できません。
- 判断済みの 3 つは、PR の更新、新しい CI の失敗や pending、新しい変更依頼で `queued` に戻ります。head・base の変更と draft 化は、open のすべての行を `queued` に戻します。証跡を無効化した台帳の承認は、同じ head で再依頼がなくてもコメント・レビュー・スレッドを再確認します。head・base が同じなら新しい証跡でゲートを通過した後、承認を再投稿せずに照合し直します。merge 直前に PR の更新や変更要求を検出した場合も merge を見送ります。
- `changes_requested` は、変更依頼より後に作者がコメントかスレッドで返信すると `queued` に戻ります。2 回目の変更依頼は、CI の失敗を伝えるものを除き、投稿前に escalate runner へ引き継ぎます。引き継ぎは行の `handoff` に残り、status が `changes_requested` のままでも、同じ head・base で次の判定を投稿するまでキューの対象です。
- `changes_requested` と `escalation` は、再依頼と task worker の引き渡しで `queued` に戻ります。オーナーの回答では `ready_to_approve` か `changes_requested` に移ります。
- GitHub が自分を login で指名している open の PR は、agent を起動せずに `relevant` と記録します。`direct-sync` は未判定の行と `dismissed` の行を `queued` にし、judge の run は agent の起動前に指名を確かめます。poller は `owned = true` の scope で受け付けた候補を自動で `relevant` と記録します。その他の scope の一致やチーム宛ての依頼は agent が判定します。
- owned の巡回は同じ head でも `closed` の行を再取得し、OPEN を確認すると `applyLive` の `REOPENED` で古い証拠を無効にします。ほかの人のレビューがあっても owned の行は対象に残ります。
- `closed` からの reopen と再依頼、release の webhook は `packages/core/src/review.ts` の関数で、webhook を受ける host が呼びます。
- `post_release_monitoring` と `recovered_monitoring` は、変更した機能を本番で直接・読み取りで確かめた結果か、30 分以上の SIEM ログの分析のどちらかで完了します。直接確かめた場合は待ち時間がありません。
- workflow が見つからない場合も照合を続けます。未訂正で証跡がないときだけ、担当者は根拠に基づき `replan` で計画を 1 回訂正できます。
- GitHub Actions の開始・結果は run ID と attempt、workflow、URL、merge の包含関係を照合します。直近 50 件から外れた開始済み run は個別に取得します。取り消し・スキップ後、後続がなければ 10 分で調査に回します。
- リリース待ち 7 日、監視期間後 3 日は調査の目安です。日数で追跡を終了しません。計画のない行だけを `delivery_abandoned` に移し、旧行で計画があれば 1 回の照合で最大 2 件ずつ結果を確認します。
- 照合後に残った仕事を `delivery.investigation` に保存します。キューは通常の予算と並列枠で優先度を下げ、同時に 1 件まで起動します。導入時点の滞留分は起動履歴から 4 時間に 1 件、24 時間に最大 6 件とし、新着を優先します。共通の後続成功がある復旧候補の調査はまとめ、完了条件は各行で照合します。同じ結果の再調査は 7、14、以後 28 日間隔です。SIEM は成功から監視期間を経た後、直接確認のみの計画と外部リリースの調査はすぐ担当へ渡します。担当者は読み取り、証跡の記録とコード修正の PR 作成を行います。Issue は修正箇所と受入条件が明確で、自動修正できるコードの問題に限ります。
- 本番操作が必要な場合は、後続の成功がないことを確認し、`deliveryctl.ts dispatch <PR_URL> --reason-code production-action --execute` で台帳に理由と承認済みの復旧・検証手順を記録します。外部リリース待ちはマージ後から、GitHub Actions の成功記録がない場合は 7 日経過後も依頼できます。画面と doctor は後続の成功や復旧を確認すると表示を外します。担当者は操作依頼の Issue を作らず、本番を操作しません。
