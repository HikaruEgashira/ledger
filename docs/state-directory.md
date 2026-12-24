# 可変データの置き場所

ledger は、読むだけのコードと、実行時に書き込むデータの置き場所を分けられる。環境変数 `LEDGER_STATE_DIR` に可変データのディレクトリを絶対パスで指定する。未設定または空なら、checkout のルートに両方を置く。相対パスはエラーになる。

コードを利用者が書き込めない場所（root 所有など）に置いて常駐させる場合に設定する。

## 分担

| 置き場所 | 内容 |
| --- | --- |
| `LEDGER_STATE_DIR` | `review-factory.db`（台帳、queue、scheduler の状態などのテーブル）、`logs/`、`review-artifacts/`、`delivery-artifacts/`、`repositories/`、`respond-workspaces/` |
| コード側の root | `app/`、`packages/`、`skills/`、`extensions/`、`config/config.toml`、`config/deterministic-review.json` |

`[jobs.<name>].cmd` や `worker_command` は実行するコマンドを決めるため、`config/config.toml` は可変データ側から読まない。どちらの root も `app/src/lib/paths.ts` の `CODE_ROOT` と `STATE_ROOT` で決まる。

## 設定方法

```sh
export LEDGER_STATE_DIR="$HOME/.local/state/ledger/data"
cd app && bun run serve
```

- ディレクトリがなければ、最初に DB を開くときに作る。
- serve が起動する CLI、定期ジョブ、worker には同じ値が渡る。手で `app/src/` の CLI、`scripts/rfq.sh`、`scripts/flow-efficiency.ts` を実行するときも同じ値を設定する。設定しないと checkout 側の DB を開く。
- launchd で常駐させる場合は、`LEDGER_STATE_DIR` を設定して `scripts/install-launchd.sh` を実行する。plist の環境変数と serve 自身のログの出力先に反映される。値は保存されないため、再実行するときも指定する。
- `launchd/reviewctl-serve.plist.in` の変更は `code-sync` では反映されない。導入済みの環境では `scripts/install-launchd.sh` を再実行する。

- `bun run start` と launchd の起動コマンドは、起動前に依存の導入と画面の build をコード側で行う。コードに書き込めない環境では、`bun install --frozen-lockfile` と `bun run build` を済ませたコードを置き、`bun run serve` で起動する。`serve` は install も build もしない。
- コード側の root に `.git` がなければ、`code-sync` は `not_a_checkout` とだけ記録して何も更新せず、serve もコードの更新による再起動をしない。`.git` を残して置く場合は、`[jobs.code-sync]` を `enabled = false` にする。

## worker

worker の作業ディレクトリはコード側の root のままである。skill に書かれた `logs/` や `review-artifacts/` などの相対パスは可変データ側を指すことを、ledger がプロンプトで伝える。runner が作業ディレクトリの外への書き込みを制限する場合は、`worker_command` で可変データのディレクトリを許可する（Claude Code と Codex CLI では `--add-dir <dir>`）。

## 既存データの移行

既存のデータは自動では移らない。serve を止め、`review-factory.db`（`-wal` と `-shm` があればそれも）、`logs/`、`review-artifacts/`、`delivery-artifacts/`、`repositories/`、`respond-workspaces/` を新しいディレクトリへ移してから、環境変数を設定して起動する。
