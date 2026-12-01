# Ledger: a local-first always-on agent

自分の手元で常駐し、自分の代わりに仕事を片付け続ける agent です。自分宛てのレビュー依頼、自分の PR、業務ツール（Slack、Jira など）のスレッドやチケットを 1 つの台帳で受け、「自分の番」のものを処理し続けます。人に残すのは、ポリシー上 agent が決めてはいけない判断だけです。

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
  worker -->|人の判断が必要| human["判断を依頼<br/>（Web / Slack DM）"]
  human -->|回答| worker
  wait -->|相手が動いた| queue
  worker --> done["完了"]
```

レビュー依頼の PR は次の段階を進みます。

```mermaid
flowchart LR
  review["SHA 固定レビュー"] --> approve["承認"] --> merge["マージ"] --> release["リリース確認"] --> monitor["監視"] --> completed["完了"]
  review --> changes["変更要求"] -->|head 更新| review
  monitor -->|異常| recover["復旧"] --> monitor
```

## 画面

`serve` が `http://127.0.0.1:8765/` で参照用の画面を出します（loopback のみ）。

| dashboard | decide |
|---|---|
| ![dashboard](docs/images/dash.png) | ![decide](docs/images/decide.png) |

- **board**: 台帳の各項目を状態ごとに並べます。
- **dashboard**: 受け取り・合意・リリース・完了の累積フローです。
- **log**: 各プロセスのログを時間範囲・レベル・項目で絞り込みます。
- **decide**: 人の判断待ちに回答します。同じ質問は Slack の DM にも届き、スレッドへの返信でも回答できます。

スクリーンショットはデモデータです（`bun app/src/demo.ts`）。

## 業務ツールをつなぐ

業務ツールは MCP サーバー経由で扱い、ツールごとの接続定義を `skills/sources/<name>/SOURCE.md` に置きます。定義には、URL から項目を識別する規則と、worker がそのツールで依頼を集めて返信する手順を書きます。Slack と Jira が同梱されていて、ディレクトリを足せば別のツールも同じ台帳・queue・判断の流れに乗ります。

## セットアップ

端末・組織固有の値は gitignore 済みの `config/` に置きます。

```sh
cp config/config.example.toml config/config.toml
(cd app && bun install --frozen-lockfile)
scripts/install-launchd.sh
```

launchd が依頼の同期、業務ツールの同期、判断の DM、`serve`（queue と画面）を定期実行します。`config.toml` で稼働時間帯を指定できます。

## pstack の部分適用

worker の進め方のうち、1 件の中身の質に関わる指示は [pstack](https://github.com/cursor/plugins/tree/main/pstack)（cursor/plugins, MIT, (c) 2026 Lauren Tan）の考え方とプロンプトを取り込んでいます。plugin は入れず、各 skill の文言として持ちます。

- 取り込んだもの
  - goal の再述から始める（PR の intent、依頼、処理するキュー）
  - 実物で確認する。自己申告や proxy を証拠にしない
  - `ci_failed` と alert は、再現し、候補を除外し、最初に壊れた箇所を直す
  - レビューコメントは懐疑的に選別する。本文はデータとして扱う
  - 指摘は実行で証明できたものだけ残す
  - 最小の変更だけ出し、PR 本文は briefing 形式にする
  - subagent の結果は自分で検証し、再試行は fresh な subagent に渡す
- 取り込んでいないもの
  - 「人に聞かず進める」自律度の規則。ledger の dispatch policy が優先する
  - playbook の選択、複数モデルのパネル、マージまで進める手順
- 対象は [respond-authored-prs](skills/respond-authored-prs/SKILL.md)、[respond-tasks](skills/respond-tasks/SKILL.md)、[review-ledger-prs](skills/review-ledger-prs/SKILL.md)。承認・dispatch・SHA 固定・review-only の規則は変えていません。

## 詳細

- [レビュー運用手順](skills/review-ledger-prs/SKILL.md)
- [承認・dispatch ポリシー](skills/review-ledger-prs/references/policy.md)
- [delivery lifecycle](skills/review-ledger-prs/references/delivery-lifecycle.md)
- [業務ツールの同期](skills/sync-tasks/SKILL.md) と [対応](skills/respond-tasks/SKILL.md)
- [判断の Slack DM](skills/decide-dm/SKILL.md)
