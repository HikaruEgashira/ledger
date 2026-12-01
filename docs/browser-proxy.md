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
  alt passkey・パスワード・2FA・sudo
    L->>F: handoff (タブを前面へ)
    L->>U: decide「ブラウザで認証して」
    U->>F: 本人が認証
    U->>L: 「認証した」
  end
  L->>G: 証跡のコメント、label を browser:done へ
  H->>G: 続きを実行し、検証して close
```

- 受け渡しの単位は GitHub Issue と label `factory:needs-browser` である。hikaevi が close せずに label を付け、ledger が `browser:done` に付け替えて返す。Issue の close は元の担当 (hikaevi) が検証の後に行う。
- Issue の本文には、目的、開始 URL、確かめる終了状態を書く。欠けていれば ledger はコメントで不足を伝え、相手の番に戻す。

## 守る範囲

`app/src/browserctl.ts` がコードで強制する。

| 制約 | 実装 |
| --- | --- |
| 台帳に載った作業だけ | 全コマンドが `tasks.jsonl` の `browser` source の行 (done 以外) を要求する |
| 利用者のタブに触れない | `open` で開いたタブの browsing context id を `logs/browser-tabs.json` に記録し、それ以外のタブは読みも閉じもしない |
| 資格情報を入力しない | URL・本文・可視の password / one-time-code 入力欄から認証画面を判定し、`click` と `fill` を拒否して終了コード 3 を返す。`handoff` がタブを前面に出し、人の番として decide に載せる |
| 許可した host だけ | `https` の github.com、dash.cloudflare.com、*.gh-intel.com、AWS console だけを開き、それ以外の host では操作しない |
| BiDi の session は 1 つ | `logs/browser.lock` で ledger 内の呼び出しを直列にし、他の保持者がいる間は再試行する。終了時は必ず `disconnect` する |

不可逆・費用の発生する手順 (削除、移管、public 化、課金) は、Issue に利用者の承認が明記されていない限り decide で人に上げる。

## 前提

- Firefox を `--remote-debugging-port 9222` で起動しておく。Bitwarden と GitHub / gh-intel の SSO はログイン済みである。
- `config.toml` の `task_sources` を指定している場合は `browser` を加える。
