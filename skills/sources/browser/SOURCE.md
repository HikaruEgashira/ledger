---
name: browser
description: Issues labeled factory:needs-browser — a step only the owner's browser session can do (App settings, API token, OAuth consent). Driven in the owner's Firefox; credentials stay with the human.
mcp: gh
hosts: [github.com]
id: '{scope}#{key}'
urls:
  - match: 'github\.com/(?<scope>[^/]+/[^/]+)/issues/(?<key>\d+)'
---

# Browser proxy

A remote host (or any agent) hands a browser-only step to this Mac by labeling the issue `factory:needs-browser`. The issue body states the goal, the start URL and the expected end state. See [docs/browser-proxy.md](../../../docs/browser-proxy.md).

## Collect

Me: every open issue with the label in the configured owners, one search call:

```sh
bun app/src/browserctl.ts collect
```

Emit each line as printed (`ball: "mine"`, `axis: "review"`). A closed or unlabeled issue is not listed; record it `done` when you see it settled.

## Act

Use only `bun app/src/browserctl.ts <cmd> <ID> ...` for the browser; never another driver, never the owner's existing tabs.

0. Run `bun app/src/browserctl.ts run <ID>` first: it executes the issue's ```browser-steps block, verifies by the API, comments the evidence and swaps the label. Exit 0 → `record --ball done` is already written; nothing left. Exit 1 → it commented what is missing or failed and set the ball theirs. Exit 3 → the human's turn is on the ledger; stop. When the answer is 「ログインした」 (Cloudflare) run `relaunch bidi`, then `run` again; when 「認証した」 or 「実行する」 run `run` again (the ledger answer approves exactly the step its question named); on 「中止」 or 「実行しない」 comment that and `record --ball theirs`. The manual steps below are the fallback for an issue without a block.
1. Read the issue and its comments. Restate the goal, the start URL and the end state to verify. Missing any → comment what is missing, remove nothing, `record --ball theirs`.
2. `open <ID> <start URL>`; then `read`, `click <ID> <visible text>`, `fill <ID> <css selector> <value>`, `goto`. Every command prints `{url, challenge, text}`.
3. Exit code 3 or a non-null `challenge` is a passkey, password, one-time code or sudo prompt. Never type into it. On github.com run `mobile <ID>` first: it presses only "Use GitHub Mobile", puts the number on the ledger as the human's turn with no options, and once the phone approval moves the page on it answers that turn 認証した itself and exits 0 (continue from `read`; never ask the human to press 認証した). If it exits 3 (no GitHub Mobile option, or not approved in time), run `handoff <ID>` (brings the tab to front), then `dispatch <ID> --reason "ブラウザで認証して (<url>)" --option "認証した" --option "中止"` and stop. On "認証した", continue from `read`.
4. Irreversible or costly steps (deleting, transferring ownership, making public, billing) need a human answer first, unless the issue says the owner already approved that exact step: dispatch and stop.
5. Verify the end state by `read` (and the API when one exists), take `shot <ID> logs/browser/<ID>.png`, then comment on the issue: what changed, measured evidence (page text, API output), and that it was done through the owner's browser. Swap the label: `gh issue edit <url> --remove-label factory:needs-browser --add-label browser:done`. `close <ID>` closes the tab you opened. `record --ball done`.
6. Do not close the issue: its owner (the remote host) resumes the work and closes it after verification.
