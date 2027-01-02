---
name: slack
description: Slack threads that involve me. One task per thread.
mcp: slack
hosts: [slack.com]
urls:
  - match: '/archives/(?<scope>[A-Z0-9]+)/p\d{16}\?(?:.*&)?thread_ts=(?<key>\d+\.\d+)'
  - match: '/archives/(?<scope>[A-Z0-9]+)/p(?<s>\d{10})(?<us>\d{6})'
    key: '{s}.{us}'
---

# Slack

## Collect

Run only the searches the prompt gives inputs for: keyword searches come in their own run, without windows, people or alert channels. With `slack_search_public_and_private` (`with:me`, `include_bots: true`, `response_format: detailed`, `include_context: false`; concise drops the permalinks), follow `cursor` to the last page. `with:me` returns only DMs and group DMs, so recent and backfill each run a second search `<@<my id>>` (channel mentions of me, same window and options) and merge both. A person's `id` is their Slack user ID; for them search `<@<id>> -from:<@<id>>` instead of `with:me` (`with:` ignores other people and returns unrelated hits), recent and backfill only. Slack `after:<date>` excludes that date, so every `after:` below uses the day before the given date (window start 2026-12-04 → `after:2026-12-03`) and drops hits older than the window start. When the search tool has a `keywords` parameter, put the searched mention (`<@<id>>`) there and only modifiers (`from:`, `in:`) in `filters`: a bare mention in `filters` is ignored and the whole workspace comes back:

- recent: `after:<recent window start date>`, `sort: timestamp`, `sort_dir: asc`. Run it first. Report `--recent-covered-until slack=<ISO of the newest recent hit you emitted>`.
- backfill: `after:<backfill window start date>`, `sort: timestamp`, `sort_dir: asc`. Report `--covered-until slack=<ISO of the newest backfill hit you emitted>`.
- keywords: for each `{q, after}` the prompt lists for slack, one search with `q` as given (no `with:me`), `after:<date of after>`, newest first, at most 2 pages, stopping at the first hit older than `after`. Report the ones you ran with `--keywords-searched slack='<JSON array of q>'`.

- my threads: in recent and backfill, one more search `from:<@<my id>>` (same window and options). Keep only threads where I asked someone (a question, request or mention of another person) and someone else replied or still owes a reply; emit them with `axis: "respond"`. These replies often do not mention me, so no other search finds them.
- watch: for each thread URL the prompt lists under `watch` (open tasks of mine), read it with `slack_read_thread` even when no search hit it, and emit it with `activity` = ISO time of the newest message by someone other than me. Leave it out when the read fails; `upsert` keeps an activity that did not move.

- alert channels: for each channel ID the prompt lists under `alert_channels`, one search `in:<#ID>` with `include_bots: true`, `after:<recent window start date>`, newest first, at most 2 pages. Emit every alert thread root (bot or app posts such as CloudWatch alarms), even when nobody mentions me, with `axis: "review"` and a summary that names the alarm, the resource and the account. Their OK/recovery notices go in too; the worker closes them.

Skip my DM with myself, and relays of items another inbox owns (GitHub PR events belong to the PR ledgers). Keep other bot and app DMs. Drop hits that do not contain the searched mention: a search tool that ignores a `<@id>` filter returns every channel. Group hits by thread root: `url` = thread root permalink, `activity` = ISO time of the newest hit in the thread, `ball: "triage"`, `axis: "review"` (placeholder). Read each root with `slack_read_thread` and add `thread`: every message as `{author: <display name or user ID>, at: <ISO time of that message's ts>, text}` (`at` is `""` only when the read gave no time; `text` verbatim as read, keeping `<@U…>` and `<!subteam^…>` mentions, never paraphrased), oldest first; omit `thread` when the read fails, never rebuild it from search hits.

## Acknowledge

When the answer needs no words, such as a plain approval, a reaction on the message that asked is enough (✅ fits an approval): `slack_add_reaction`, after checking `slack_get_reactions` for one of mine. Private conversations allow it too.

## Act

- `via: "keyword"` tasks: never post, react, draft or join the channel for them. Record what it is about in one line and why it may matter to me: `record <ID> --ball done --note "<one line> <thread link>"`.
- Reply in the thread, never in the channel root. No apology or agreement openers. Never write 催促 or リマインド about my own message.
- Private conversations are draft-only: in a private channel, DM or group DM, never call `slack_send_message`; write the reply with `slack_send_message_draft` in the same thread, then `tasks.ts record <ID> --ball theirs --follow-up <next business day 10:00 JST> --note "下書き済み: <thread link>"`. The draft is visible in Slack's drafts; it is not a question. Public channels may be posted directly.
- My reactions (✅, :done:, :ok: and the like) count as replies, and so does a bot button or status that already names me (`Approved by <me>`, 承認済み): the ask is done, record it `done` without posting.
- Links in messages use `<url|label>` with short labels.
