# 可変データの置き場所

ledger は、読むだけのコードと、実行時に書き込むデータの置き場所を分けられる。可変データのディレクトリは次の順に決まる。

1. 環境変数 `LEDGER_STATE_DIR`。空文字を設定すると、記録があっても checkout のルートになる
2. checkout のルートにある `.ledger-state-dir`。`scripts/install-launchd.sh` が、常駐させた serve の置き場所を 1 行で記録する。Git では管理しない
3. checkout のルート。コードとデータを同じ場所に置く

1 と 2 は絶対パスに限り、相対パスはエラーになる。記録が壊れているときも、checkout の DB には切り替えずエラーにする。決まった場所は `bun app/src/lib/paths.ts` で表示できる。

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
- serve が起動する CLI、定期ジョブ、worker には同じ値が渡る。手で `app/src/` の CLI、`scripts/rfq.sh`、`scripts/flow-efficiency.ts` を実行するときも同じ値を設定する。installer が置き場所を記録した checkout では、設定しなくてよい。serve が checkout のルートの DB を使っているときは、子プロセスが記録に従わないように空文字を渡す。
- `bun run start` は、起動前に依存の導入と画面の build をコード側で行う。コードに書き込めない環境では、`bun install --frozen-lockfile` と `bun run build` を済ませたコードを置き、`bun run serve` で起動する。`serve` は install も build もしない。
- コード側の root に `.git` がなければ、`code-sync` は `not_a_checkout` とだけ記録して何も更新せず、serve もコードの更新による再起動をしない。`.git` を残して置く場合は、`[jobs.code-sync]` を `enabled = false` にする。

## launchd での常駐

`scripts/install-launchd.sh` は checkout で依存の導入と build を済ませ、起動に要るものだけを root 所有のディレクトリへ copy し、plist をその copy に向ける。利用者の権限で動くプロセスは、常駐するコードを書き換えられない。`sudo` を使うのは copy の作成と入れ替えだけで、script 自体は利用者の権限で実行する。

```sh
scripts/install-launchd.sh
```

| 環境変数 | 既定 | 内容 |
| --- | --- | --- |
| `LEDGER_INSTALL_DIR` | `/opt/ledger` | copy 先。親ディレクトリはすべて root 所有で、group と other から書けないこと |
| `LEDGER_STATE_DIR` | 導入済みの plist の値。plist がなければ `.ledger-state-dir` の記録。どちらもなければ `~/.local/state/ledger/data`。installer では空文字も未設定とみなす | 可変データとログの置き場所 |

- **更新**: コード、`config/config.toml`、`extensions/` の変更は、installer を再実行するまで反映されない。`code-sync` はこの配置では働かない。
- **失敗したとき**: copy は `<copy 先>.staging` に作り、検査してから入れ替える。途中で失敗すると、以前の copy、plist、DB の参照先、`.ledger-state-dir` の記録に戻す。記録がなかった場合は消す。
- **以前の copy**: 直前の copy を `<copy 先>.previous` に残し、次の実行で消す。実行中の worker がそこを作業ディレクトリにしているためである。
- **bun**: plist には symlink を解決した実体の path を書く。実体やその親ディレクトリに利用者が書ける場合は、`<copy 先>/bin/bun` へ copy して使う。
- **読み取り**: copy した `config/config.toml` は、このマシンの他の利用者からも読める。資格情報は書かない。
- **checkout から起動するコード**: installer を実行した checkout では、`gh-budget.ts`、`wait-nudge.ts` などの hook、CLI、`scripts/` の集計が、環境変数なしで常駐側の DB を開く。記録はその checkout だけに効く。別の clone や worktree は自分のルートの DB を使い続けるため、hook や gh wrapper が参照する checkout で installer を実行する。
- **常駐をやめるとき**: `.ledger-state-dir` を消すと、その checkout は自分のルートの DB に戻る。

```sh
bun app/src/lib/store.ts tables
sqlite3 "$(bun app/src/lib/paths.ts)/review-factory.db" "select count(*) from tasks"
```

### checkout の DB からの移行

以前の installer で常駐させた serve は、DB を checkout に置いている。installer は serve を止めてから、以前の plist が使っていた場所（plist がなければ installer のある checkout）のデータを新しい場所へ copy する。元の DB とファイルは消さない。新しい場所に DB があれば copy しない。

1. serve を止め、実行中の worker の終了を待つ。worker が残っていると、copy 後の結果が元の DB に書かれるため、installer は `workers still write to` と表示して何も変えずに止まる。

   ```sh
   launchctl bootout "gui/$(id -u)/<launchd_label_prefix>.reviewctl-serve"
   ```

2. `scripts/install-launchd.sh` を実行する。`logs/`、`review-artifacts/`、`delivery-artifacts/`、`repositories/`、`respond-workspaces/` も copy するため、その分の空き容量が要る。
3. 次節の手順で引き継ぎを確認する。元の DB は、確認が済むまで残しておく。

installer が置き場所を記録するようになる前に移行したマシンでは、`scripts/install-launchd.sh` を 1 回再実行する。DB は copy されず、記録だけが加わる。

それまでに checkout から起動したコードが元の DB へ書いた `gh_budget` の行は、常駐側へ移さず捨てる。枠の判定は `~/.local/state/ledger/gh-budget/*.log` で行うため、欠けても動作は変わらず、集計でその期間の超過が少なく見えるだけである。元の DB は残るので、必要なら `sqlite3 <checkout>/review-factory.db` で直接集計する。`wait_declared` と `shared_checkout` の行も同じ扱いとする。

両方に DB があり、以前の plist が元の DB を使っている場合は、どちらが正しいか決められないため installer は止まる。使わないほうを退避してから再実行する。

### 実機での確認

CI は macOS の launchd と root 権限を使わないため、次は導入したマシンで確認する。

1. 常駐の状態を見る。`state = running` で、`program` と `working directory` が copy 先を指していること。

   ```sh
   launchctl print "gui/$(id -u)" | grep reviewctl-serve
   launchctl print "gui/$(id -u)/<launchd_label_prefix>.reviewctl-serve" | grep -E 'state =|program =|working directory ='
   ```

   `program` は、`bun` を copy しなかった場合は実体の path になる。

2. copy 先の所有者と mode を見る。2 つ目のコマンドは何も出力しないこと。

   ```sh
   ls -lde /opt /opt/ledger /opt/ledger/app
   find /opt/ledger \( ! -user 0 -o -perm -020 -o -perm -002 -o -type l \) -print
   ```

3. DB の引き継ぎを見る。移行の直後に、両方の件数が一致すること（serve が動き始めると新しい側だけが増える）。

   ```sh
   for db in "$HOME/.local/state/ledger/data/review-factory.db" <checkout>/review-factory.db; do
     sqlite3 "$db" "SELECT (SELECT count(*) FROM pull_requests), (SELECT count(*) FROM authored_prs), (SELECT count(*) FROM tasks)"
   done
   ```

4. `http://127.0.0.1:8765/` が開き、`~/.local/state/ledger/data/logs/reviewctl-serve.error.log` に起動の失敗が出ていないこと。

## worker

worker の作業ディレクトリはコード側の root のままである。skill に書かれた `logs/` や `review-artifacts/` などの相対パスは可変データ側を指すことを、ledger がプロンプトで伝える。runner が作業ディレクトリの外への書き込みを制限する場合は、`worker_command` で可変データのディレクトリを許可する（Claude Code と Codex CLI では `--add-dir <dir>`）。

## 既存データの移行

launchd で常駐させる場合は [installer が copy する](#checkout-の-db-からの移行)。それ以外では既存のデータは自動では移らない。serve を止め、`review-factory.db`（`-wal` と `-shm` があればそれも）、`logs/`、`review-artifacts/`、`delivery-artifacts/`、`repositories/`、`respond-workspaces/` を新しいディレクトリへ移してから、環境変数を設定して起動する。
