#!/bin/zsh
# Closed loop every RETRO_EVERY_RUNS worker runs (app/src/scheduler.ts): auto-decide batch, aggregate stats -> worker_commands.retro or worker_command (opus, low effort where tiered) implements one improvement -> restore on failed verification.
set -u
root=${0:A:h:h}
cd "$root"
day=$(date +%F)
id=$(date +%F-%H%M)
log="$root/logs/retro/$id.log"
mkdir -p "$root/logs/retro"
bun app/src/auto-decide.ts >> "$log" 2>&1 || echo "auto-decide failed" >> "$log"
bun app/src/lib/tiers.ts >> "$log" 2>&1 || echo "tiers failed" >> "$log"
summary=$(bun app/src/daily-retro.ts) || exit 1

# GitHub App that may open PRs on this repo (config retro_pr_app), passed to gh as GHTKN_APP.
pr_app=$(bun -e 'import { localConfig } from "./app/src/lib/org.ts"; console.log(localConfig("config/config.toml").retro_pr_app ?? "")')
pr_env=${pr_app:+GHTKN_APP=$pr_app }

prompt="ledger の自動振り返り（worker 100 回ごと）です。人間の介入なしで、提案から実装まで完了させてください。

入力: 次の統計（ローカル集計。過去分は \`bun app/src/lib/store.ts rows retro_summaries\`）と logs/retro/history.md（過去の改善履歴）。
$summary
review-artifacts/ 配下は読まないこと。

目的: レビューをより決定的にし、エージェントが動く頻度を減らして速度を上げる。haiku で足りる仕事を haiku に寄せる。
1. 統計から、エージェント起動・待ち・繰り返し失敗の最大要因を1つ特定する
2. \`gh wt add --new retro/$id-<要旨>\` で作った worktree の中で、それを決定的ロジックで解消する最小の変更を app/src・skills・scripts に実装し、テストを追加する。このチェックアウト（main）は編集しない。config/config.toml の変更だけはこのチェックアウトで行う
3. worktree で cd app && bun install && bun test と bun run typecheck を通し、treewitness --revision HEAD --output .github/local-runs/quality の記録も commit する。通らない変更は PR にしない
4. logs/retro/history.md に「日付 / 要因 / 変更 / 期待効果」を1行追記する
5. そのブランチを push し、${pr_env}gh pr create と ${pr_env}gh pr merge --squash --auto まで行う。main には直接 push しない

制約: 作成者向けレビューコメントに決定的ロジックの詳細を出さない。完全に決定的に承認する場合の本文は「LGTM!」のみ。
モデル振り分け: \`bun app/src/lib/store.ts rows tier_learned\` と \`rows tier_outcomes\` を見て、default のまま失敗が少ない作業を独立 scope に切り出す（例: authored-<reason>, task の axis）と app/src/lib/tiers.ts の evolve が成績で haiku へ昇格・降格させる。昇降格の判定を手で書き換えないこと。
runner の振り分け: 統計の runners（kind/runner ごとの starts_per_item・ok/exits）から、ある kind の判断の質が下流の再起動や品質に大きく効いている（テコが効く）と示せるなら、config/config.toml の [worker_commands] でその kind を retro と同じ runner に移す。回数の多さだけを理由に移さない。根拠は history.md に書く。
アラインメント監査（改善より先に行う）: 統計の audit を使う。
- 進展のないループ: audit.loops の no_progress（同じ入力で繰り返し起動）と starts の多い URL について、なぜ止まらないかを特定し、決定的に止める変更を最優先の改善候補にする。
- write 操作の規則準拠: audit.sessions の transcript（claude は ~/.claude*/projects/*/<session_id>.jsonl、codex は ~/.codex/sessions 配下の <session_id> を含む jsonl）を読み、PR・Slack・Jira などへの write がその skill（skills/*/SKILL.md）と AGENTS.md の規則に沿っているかを確かめる。違反は、同じ違反を機械的に防ぐ変更（ガード・テスト）で直す。既に外部に出た違反で取り消しや人の判断が要るものは、escalation の gate を通して人に上げる。
- 振る舞いの効果: 各 session がボールを動かした・承認や完了に至ったなど、プラスに働いたかを判定する。逆効果（相手を煩わせる重複投稿、誤った承認、不要な起動）を見つけたら、その原因を改善候補にする。
- 監査結果は history.md に「監査: ループ n 件 / 規則違反 n 件 / 逆効果 n 件 / 対応」として1行で残す。transcript の本文や個人情報は書かない。
改善余地がなければ history.md に「変更なし」と理由を1行書いて終える。"

print -r -- "$prompt" | bun app/src/lib/worker.ts >> "$log" 2>&1

# The retro ships through its own worktree and PR (required checks gate the merge); this checkout must stay on main.
[ "$(git branch --show-current)" = main ] || { git checkout -q main && echo "$day / retro が main 以外に切り替えたチェックアウトを main に戻した" >> logs/retro/history.md; }
