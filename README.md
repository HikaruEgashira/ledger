# Ledger: a local-first always-on agent

自分の手元で常駐し、自分の代わりに仕事を片付け続ける agent です。自分宛てのレビュー依頼、自分の PR、業務ツール（Jira など）のスレッドやチケットを 1 つの台帳で受け、「自分の番」のものを処理し続けます。人に残すのは、ポリシー上 agent が決めてはいけない判断だけです。

- **local-first**: 自分のマシンで動きます。台帳・状態・判断の記録は手元の SQLite に置き、GitHub や業務ツールには自分の認証（ghtkn、MCP）で接続します。画面は loopback だけで開きます。
- **always-on**: launchd が同期と queue を回し続けます。新しい出来事は inbox に入り、相手待ちには期限を、判断待ちには催促を持たせて、手を離しても止まりません。

PR の完了条件は承認やマージではありません。レビュー時に決めたリリース計画どおりにデプロイされ、監視時間を通して健全だったことを証跡として残した時点で完了です。

![board](docs/images/board.png)

## 考え方

- **台帳が唯一の操作範囲**: agent が触れるのは台帳に載った PR・スレッド・チケットだけです。候補を推測して広げません。
- **ball を持っている側が動く**: どの項目も「自分の番」「相手の番」「人の判断待ち」「完了」のいずれかです。自分の番のものだけを agent が処理し、相手の番にはフォローアップの期限を持たせます。
- **SHA を固定して判断する**: レビューは特定の base/head に対する判断です。head、CI、レビュースレッドが変われば以前の判断は無効になり、最初からやり直します。
- **不明は安全の根拠にしない**: 確認できない状態では承認しません。
- **人には判断だけを渡す**: 業務リスクの受容や意図が曖昧なときなど、決められた理由のときだけ人に聞きます。答えは過去の判断として蓄積され、次の判断に使われます。
- **1 件の中身は実物で詰める**: 進め方の一部は [pstack](https://github.com/cursor/plugins/tree/main/pstack)（MIT）の考え方を取り入れています。goal の再述から始め、自己申告でなく実物で確認し、指摘は実行で証明できたものだけ残します。可逆な作業では人を待たず、進めてから提示します。不可逆な操作と policy 上の判断だけは止まります（[pstack とのマッピング](docs/pstack-mapping.md)）。

## 全体フロー

```mermaid
flowchart LR
  subgraph intake["受け取る"]
    rr["自分宛てのレビュー依頼"]
    own["自分の PR"]
    sj["業務ツールのスレッド / チケット<br/>（MCP 経由）"]
  end
  intake --> ledger[("台帳")]
  ledger --> queue["queue"]
  queue --> worker["agent が処理"]
  worker -->|自分の番が終わった| wait["相手の番<br/>（期限で再確認）"]
  worker -->|人の判断が必要| human["判断を依頼<br/>（Web / GitHub Issue）"]
  human -->|回答| worker
  wait -->|相手が動いた| queue
  worker --> done["完了"]
```

レビュー依頼の PR は次の status を進みます（`packages/core/src/pr.ts`）。merge 前の行は head の更新・draft 化・CI の完了・オーナーの回答で `queued` に戻り、以前の判断は無効になります。機械的な取り込みは `candidate` に止まり、agent が担当かを判断した記録（`relevance`）のある行だけがレビュー・承認・merge・デプロイ承認・nudge に進みます（`formal/Formal/Review.lean` `review_needs_relevance`）。

```mermaid
stateDiagram-v2
  direction LR
  [*] --> candidate: poller・GitHub のレビュー依頼から機械的に取り込む
  [*] --> queued: task の worker が会話から担当と判断して渡す（tasks.ts review）
  candidate --> queued: agent が文脈から自分の担当と判断（reviewctl judge）
  candidate --> dismissed: agent が担当外と判断
  dismissed --> [*]
  queued --> ready_to_approve: レビューで承認可
  queued --> waiting_ci: CI 待ちだけが残る
  queued --> changes_requested: 変更要求
  queued --> human_required: 人の判断が必要
  waiting_ci --> queued: CI 完了
  changes_requested --> queued: head 更新
  human_required --> queued: オーナーが回答
  ready_to_approve --> approval_pending_verification: 承認を投稿
  approval_pending_verification --> approved: 承認後のスレッドと live 状態を再確認
  approved --> merged_waiting_release: 作者がマージ
  merged_waiting_release --> release_in_progress: リリース開始
  release_in_progress --> post_release_monitoring: リリース成功
  release_in_progress --> recovering: リリース失敗
  post_release_monitoring --> recovering: 劣化・インシデント
  recovering --> recovered_monitoring: 復旧成功
  post_release_monitoring --> completed: リリース計画の証跡がそろう
  recovered_monitoring --> completed: リリース計画の証跡がそろう
  completed --> [*]
```

## 画面

`serve` が `http://127.0.0.1:8765/` で参照用の画面を出します（loopback のみ）。

| dashboard | decide |
|---|---|
| ![dashboard](docs/images/dash.png) | ![decide](docs/images/decide.png) |

- **ledger** は全カードを状態別に表示する。リポジトリ、タイトル、番号で検索できる。
- **dashboard** は初期画面である。台帳の累積フローと、このホストで有効にした拡張を表示する。
- **decide**: 人の判断待ちは ledger の `human_required` に並び、サイドパネルから回答します。同じ質問は GitHub の通知 Issue（`notify_repo` と `notify_user` を設定した場合）にも bot が起票して利用者を assign し、その Issue へのコメントでも回答できます。

スクリーンショットはデモデータです（`bun app/src/demo.ts`）。

## 業務ツールをつなぐ

業務ツールは MCP サーバー経由で扱い、ツールごとの接続定義を `skills/sources/<name>/SOURCE.md` に置きます。定義には、URL から項目を識別する規則と、worker がそのツールで依頼を集めて返信する手順を書きます。Jira が同梱されていて、ディレクトリを足せば別のツールも同じ台帳・queue・判断の流れに乗ります。

## セットアップ

Bun があれば、リポジトリのルートから台帳の CLI と画面を起動できる。

```sh
bun --no-install app/src/reviewctl/cli.ts list
cd app && bun run start
```

画面は `http://127.0.0.1:8765/` で開く。終了は Ctrl-C である。組織や同期先は `config/config.example.toml` を `config/config.toml` にコピーして指定する。macOS で画面を常駐させる場合は `scripts/install-launchd.sh` を実行する。同期と poller は serve が `app/src/scheduler.ts` で回す。

## 詳細

- [レビュー運用手順](skills/review-ledger-prs/SKILL.md)
- [承認・dispatch ポリシー](skills/review-ledger-prs/references/policy.md)
- [delivery lifecycle](skills/review-ledger-prs/references/delivery-lifecycle.md)
- [業務ツールの同期](skills/sync-tasks/SKILL.md) と [対応](skills/respond-tasks/SKILL.md)
- [判断の GitHub 通知](app/src/decide-gh.ts)
- [pstack とのマッピング](docs/pstack-mapping.md)
- [agent runner の設定](docs/agent-runner.md)

Dashboard は台帳の累積フロー、Task 件数と期末未完了 Task の年齢分布を標準で表示する。Task の件数と年齢は SQLite の `task_events` テーブルに記録した遷移履歴（作成・close・再open）から集計し、記録開始前に作成された Task は集計対象外とする。day・week・hour で期間を切り替える。Task の集計は日別と時間別である。箱は第1〜第3四分位数、中央の線は中央値、ひげの両端は最小値と最大値を表す。ホスト固有の拡張は `config/config.toml` の `dashboard_plugins` で選ぶ。Performance Monitoring は直近24時間の実測値を表示する。`host-health` は root 権限なしで load average・CPU 使用率・CPU 上位プロセス・熱による速度上限を毎周期記録し（SQLite、30日保持）、グラフに出す。`host-health` は全ホストグラフをまとめて有効にし、`host-disk`・`host-memory`・`host-cpu`・`host-loadavg`・`host-top` で個別に選べる。観測値がないグラフは表示しない。ポイントを指すかタップするか、グラフにフォーカスして左右キーを押すと、観測時刻と値を確認できる。

## Host extensions

公開リポジトリは汎用の core だけを持つ。組織固有の手順・名前は gitignore された `extensions/` に置く。

- `extensions/<core のパス>`（例: `extensions/skills/respond-tasks/SKILL.md`）があると、worker は core の skill に続けてそれを読む。
- `extensions/skills/sources/<name>/SOURCE.md` は connector を追加する。同名なら core の connector を置き換える。
- 組織固有の値（org、通知先など）は `config/config.toml` に置く。
