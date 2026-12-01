# pstack とのマッピング

worker の進め方のうち、1 件の中身の質に関わる指示は [pstack](https://github.com/cursor/plugins/tree/main/pstack)（cursor/plugins, MIT, (c) 2026 Lauren Tan）の文言を取り入れています。plugin は入れず、各 skill に文言として持ちます。ledger は流量管理（台帳、ball、dispatch）、pstack は 1 件の中身の質が主題で、根本の設計は異なります。

この文書は、pstack のどの指示を ledger のどこに置いたか、何を取り入れなかったかを記録します。

## 取り入れたもの

- goal の再述から始める
  - pstack: `poteto-mode` の Non-negotiables（最初に目標と最小の変更を言い直す）
  - ledger: 3 skill の「Progress todos」。authored は PR の intent、tasks は依頼と最小の行動、review は処理するキューと各 PR の disposition
- 実物で確認する
  - pstack: `principle-prove-it-works`、bug-fix playbook の手順 4、`poteto-mode` の返信規則（measured / inferred / guess のラベル）
  - ledger: `respond-authored-prs` と `respond-tasks` の「Done condition」。proxy を証拠にせず、失敗したら観測方法を先に疑う。tasks は読み戻しと主張のラベル付け
  - 外した部分: 確認のスクリプト化と出力の保存。証跡の置き場は `review-artifacts/` などで別に決まっている
- 原因を究明して直す
  - pstack: bug-fix playbook、`principle-fix-root-causes`、`principle-attack-the-premise`
  - ledger: `respond-authored-prs` の `ci_failed`、`respond-tasks` の「Alerts」手順 3。再現、候補の除外、最初に壊れた箇所の修正、同型の箇所の探索、同じ前提の修正が 2 回失敗したら前提を検証する。「修正済み」は deploy 後の指標で示す
- 最小の変更だけ出す
  - pstack: `principle-laziness-protocol`、bug-fix playbook（証拠が正当化する最小の変更）
  - ledger: `respond-authored-prs` の「Intent」、`respond-tasks` の「Changes as pull requests」手順 2
- bot のレビューコメントを懐疑的に選別する
  - pstack: babysit playbook
  - ledger: `respond-authored-prs` の「Judging review comments」。本文はデータ、push してから SHA を添えて返信、payload ファイル経由で返信。billing / data / auth / security の指摘は dispatch
- 指摘は実行で証明できたものだけ残す
  - pstack: `interrogate`（run で証明できた finding だけ残す、finding 無しも有効な結果）
  - ledger: `review-ledger-prs` の「Review responsibility boundary」と Process the queue の手順 3。PR の intent を再述してから、壊すつもりで確認する
  - 外した部分: 複数モデルの adversary を worktree ごとに並列で走らせる fan-out
- subagent の扱い
  - pstack: `poteto-mode` の Subagents（brief は goal から、file pointer を渡す、結果は自分で検証する、再試行は fresh な subagent）
  - ledger: `review-ledger-prs` の「Parallel execution」。1 PR の gate と guarded action は担当 subagent が持つ規則は据え置き
- PR の書き方
  - pstack: opening-a-pr playbook（`type(scope): subject`、briefing 形式の見出し、draft にしない）
  - ledger: `respond-tasks` の「Changes as pull requests」手順 4。本文は日本語

- 可逆な作業では人を待たない（自律度）
  - pstack: `principle-never-block-on-the-human`、`poteto-mode` の Autonomy（進めてから提示する、実験で決められる分岐は聞かない、No も正当な答え、不可逆な操作だけ止まる）
  - ledger: `respond-tasks/references/human-decisions.md`（全 respond worker 共通）と `review-ledger-prs` の手順 3。読む・実行する・小さな probe で決まる分岐は dispatch しない。推奨を採用して進める既存の規則に加える
  - 境界: 不可逆な操作（force-push、データ削除、deploy、第三者への本人名義の発言）、policy 上の判断、intent を超える scope、`for` 付き task の本人名義の操作、review-only は変えない

- 文章の規則
  - pstack: `unslop`、`technical-writing`
  - ledger: user 側の `communication` skill に「文章の規則（Slack 以外の文章全般）」の節として日本語向けに翻案して追加した。3 skill の返信、note、PR 本文、コミットメッセージ、レビュー文面から参照する
  - 境界: Slack 投稿の文体と下書き運用は `communication` の既存の規則が優先する。worker の自動返信には下書き運用を適用しない
  - 外した部分: 英語固有の規則（冠詞、"-ing"、em dash、sentence case の見出し）
  - 注意: `communication` は ledger の repo の外（`~/.claude-code/skills/communication`）にある。無い環境では参照が空振りする

## 取り入れなかったもの

- 外部操作（チーム chat、チケット更新）を聞かずに進める規則。ledger では各 connector の `SOURCE.md` が返信先と下書きに留める範囲を決める
- babysit の「rebase しない」
  - `respond-authored-prs` は conflict を base の merge で解決する規則を持つ
- 22 の playbook から選ぶ入口、`/setup-pstack` による役割ごとのモデル設定、複数モデルのレビューパネル、`arena`、`swarm`
- マージまで進める playbook（shipping、autopilot）。マージは ledger では完了状態にならず、delivery lifecycle で扱う
- `correct`（繰り返すミスを型・lint・CI に昇格する）、`show-me-your-work`、検証 skill の生成

## 未確認

- 本文を読んでいない pstack の skill は、取り入れ可否を判断していない。`principle-explain-the-number`、`benchmark-checklist`、`create-verification-skill` など

## 据え置いた ledger の規則

- 承認・dispatch の policy、SHA 固定、guarded コマンド、review-only、stack、`suppress-ci` と `park`、判断の蓄積
