# Item notes: one line per event for the timeline

The sidebar timeline shows what happened on an item only through these notes; ledger never reads the item itself. Write them while you work, from what you already read.

```sh
bun app/src/notes.ts add <ITEM_URL> --at <ISO8601> --summary "<one line>"
```

- One note per event you read that has not been noted before: a message or reply, a ticket comment or status change, a PR review, review comment batch, CI result or push. Skip events already noted: `rg '<ITEM_URL>' logs/item-notes.log` shows the previous notes.
- `<ITEM_URL>`: the item the event happened on (the thread, issue or PR URL as the source's SOURCE.md keys it), not a permalink to an unrelated item. The source is derived from it.
- `--at`: when the event happened in the source, not now.
- `--summary`: one line, at most 160 chars, in Japanese: who did what and what it means for the ball (e.g. `相手: 期限を金曜に延長、こちらの回答待ち`). Your own actions in this run get a note too.

Never put into a summary: customer or end-user information (names, contact details, company names of customers, account or transaction data, any personal data), credentials or secrets (tokens, passwords, keys, internal URLs with tokens), or verbatim quotes of message bodies. Describe the event at the level of "what kind of request, what changed, whose move". When an event cannot be summarized without such information, write only its kind (e.g. `相手: 顧客データを含む問い合わせを追記`).

A note is part of the done condition: before exiting, every event you read in this run has a note.
