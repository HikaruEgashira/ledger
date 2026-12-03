# ブラウザの代理操作

hikaevi などリモートの担当が「利用者のブラウザでしかできない手順」に当たったとき、その手順をこの Mac の常駐 ledger が引き取り、利用者が普段使っている Firefox で代理操作する。全体の流れは [hikaevi の docs/roadmap-factory.md](https://github.com/gh-intel/hikaevi/blob/main/docs/roadmap-factory.md) にある。

## 受け渡し

```mermaid
sequenceDiagram
  participant H as hikaevi
  participant G as GitHub Issue
  participant L as ledger (Mac Studio)
  participant F as Firefox (BiDi :9222)
  participant U as 利用者
  H->>G: label factory:needs-browser<br/>本文に目的・開始 URL・終了状態
  L->>G: browserctl collect (search 1 回)
  L->>L: tasks.jsonl に browser の行 (ball mine)
  L->>F: open / read / click / fill
  F-->>L: {url, challenge, text}
  alt GitHub の sudo・2FA で GitHub Mobile の選択肢がある
    L->>F: mobile (「Use GitHub Mobile」だけを押す)
    F-->>L: 確認の番号
    L->>U: decide「GitHub Mobile で承認してください（番号 NN）」
    U->>U: スマートフォンで番号を選んで承認 (人がするのはこれだけ)
    L->>F: 元のページに進んだことを検出
    L->>L: 人の番を agent が「認証した」で閉じて続行
  else passkey・パスワード・2FA・sudo (GitHub Mobile が無い、または期限切れ)
    L->>F: handoff (タブを前面へ)
    L->>U: decide「ブラウザで認証して」
    U->>F: 本人が認証
    U->>L: 「認証した」
  end
  L->>G: 証跡のコメント、label を browser:done へ
  H->>G: 続きを実行し、検証して close
```

- 受け渡しの単位は GitHub Issue と label `factory:needs-browser` である。hikaevi が close せずに label を付け、ledger が `browser:done` に付け替えて返す。Issue の close は元の担当 (hikaevi) が検証の後に行う。
- Issue の本文には、手順を ```` ```browser-steps ```` の JSON ブロックで書く。欠けていれば `browserctl run` がコメントで不足を伝え、相手の番に戻す。

## 手順の形式

```json
{
  "goal": "gh-intel-monitor が push の event を購読していることを確かめる",
  "start": "https://github.com/organizations/gh-intel/settings/apps/gh-intel-monitor/permissions",
  "steps": [{ "op": "read" }, { "op": "expect", "text": "Subscribe to events" }],
  "verify": { "api": "apps/gh-intel-monitor", "jq": ".events | join(\",\")", "expect": "push" },
  "approved": []
}
```

| 項目 | 意味 |
| --- | --- |
| `goal` | 目的。証跡のコメントに載る |
| `start` | 最初に開く URL。許可した host だけ |
| `steps` | `read`、`goto{url}`、`click{text}`、`fill{selector,value}`、`expect{text}` を順に実行する。`click` の text は可視の文字列 (`input[type=submit]` の value を含む) と完全一致させる |
| `verify` | 終了状態を GitHub REST の GET で確かめる。`jq` の出力に `expect` が含まれれば成功とする。Firefox は再読み込みで入力の状態を復元するため、画面の再読み込みでは判定しない |
| `approved` | 利用者が承認済みの不可逆・費用の操作の text。ここに無い削除・移管・public 化・課金などの `click` は decide に上げる |

常駐の `reviewctl-serve` は、`config.toml` に `browser_proxy = true` があれば 2 分ごとに `bun app/src/browserctl.ts tick` を実行する。`tick` はモデルを使わず、次を行う。

1. `collect` の結果を台帳に取り込む。
2. 自分の番の行に `run` を実行する。終了コード 1 で相手の番に戻した行は、Issue の本文が変わるまで再実行しない。失敗のコメント自体が Issue の更新時刻を進めるためである (`logs/browser-runs.json`)。
3. 人の番の答えで続ける。「認証した」「実行する」は `run` をやり直し、「ログインした」は `relaunch bidi` の後に `run` をやり直す。「中止」「実行しない」は Issue にコメントし、相手の番に戻す。
4. label が外れた行は done にする。

`bun app/src/browserctl.ts run <ID>` が 1 回で手順を通す。終了コードは、0 が `browser:done` まで完了、3 が人の番を台帳に載せた (答えの後に `run` をやり直す)、1 が不足または検証の失敗 (Issue にコメントし相手の番) である。

## 守る範囲

`app/src/browserctl.ts` がコードで強制する。

| 制約 | 実装 |
| --- | --- |
| 台帳に載った作業だけ | 全コマンドが `tasks.jsonl` の `browser` source の行 (done 以外) を要求する |
| 利用者のタブに触れない | `open` で開いたタブの browsing context id を `logs/browser-tabs.json` に記録し、それ以外のタブは読みも閉じもしない |
| 資格情報を入力しない | URL・本文・可視の password / one-time-code 入力欄から認証画面を判定し、`click` と `fill` を拒否して終了コード 3 を返す。`handoff` がタブを前面に出し、人の番として decide に載せる |
| 許可した host だけ | `https` の github.com、dash.cloudflare.com、*.gh-intel.com、AWS console だけを開き、それ以外の host では操作しない |
| BiDi の session は 1 つ | `logs/browser.lock` で ledger 内の呼び出しを直列にし、他の保持者がいる間は再試行する。終了時は必ず `disconnect` し、SIGTERM・SIGINT・SIGHUP でも `disconnect` してから終わる (切断せずに落ちると Firefox の再起動まで繋がらない) |

## GitHub Mobile での本人確認

GitHub の本人確認 (sudo の Confirm access、ログインの 2 段階認証) では、`browserctl mobile <ID> [秒]` を使う。

1. 画面の可視のボタンとリンクから、GitHub Mobile の方式だけを選ぶ (`pickMobile`)。passkey、パスワード、authenticator、SMS、security key、recovery の語を含む操作は選ばない。agent が押すのはこの 1 つだけで、値は何も入力しない。
2. 画面に出た 2〜3 桁の確認の番号を読み取り、`tasks.ts dispatch` で「GitHub Mobile で承認してください（番号 NN）」を人の番として載せる。選択肢は付けない。人がするのはスマートフォンでの承認だけで、ledger の「認証した」は人に押させない。番号が変われば載せ直す。
3. 4 秒ごとに短い BiDi session で画面を読み、認証の画面を抜けたら、agent 自身が人の番を「認証した」(`by: auto`) で閉じ、`record --ball mine` で自分の番に戻して終了コード 0 で続ける。期限 (既定 600 秒) を過ぎるか、再送できなくなったら、番号を消して「Firefox で本人確認を通して」に「認証した / 中止」の選択肢を付けて載せ直し (人に選択肢を見せるのはこのときだけ)、終了コード 3 を返す。GitHub の確認の要求は約 1 分で切れるため、期限内は `mobile` が GitHub Mobile の Retry で再送し、新しい番号を載せ直して待ち続ける。この間も人の番に選択肢は付けない。
4. GitHub Mobile の選択肢が無い画面では何も押さず、タブを前面に出して終了コード 3 を返す。従来の `handoff` と decide の「認証した / 中止」に戻す。

不可逆・費用の発生する手順 (削除、移管、public 化、課金) は、Issue に利用者の承認が明記されていない限り decide で人に上げる。

## Cloudflare のログイン

remote-debugging を開いた Firefox では Cloudflare のログイン (GitHub org の SSO の前段の Cloudflare Access を含む) が OAuth の戻りで `invalid state` になり通らない。`run` は Cloudflare のログイン画面に当たると次の順で人の番にする。

1. `browserctl relaunch normal` で Firefox を通常起動に切り替える。開いているタブは閉じるが、「以前のセッションを復元」で戻せる。
2. decide に「Cloudflare にログインして」を「ログインした / 中止」で載せる。
3. 「ログインした」の後、agent が `browserctl relaunch bidi` で BiDi 付きに戻し、`run` をやり直す。ログインの session は再起動しても残る。

## 前提

- Firefox を `--remote-debugging-port 9222 --remote-allow-hosts localhost` で起動しておく (`browserctl relaunch bidi`)。Bitwarden と GitHub / gh-intel の SSO はログイン済みである。
- `config.toml` の `task_sources` を指定している場合は `browser` を加える。
