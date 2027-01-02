// Collects what SOURCE.md "Collect" describes: every search to its last page, then each new thread once.
import { type CollectIo, type Collected, type CollectedItem, type CollectPlan, pooled, prLinks } from "../../../app/src/lib/collector.ts";
import type { ThreadMessage } from "../../../app/src/threads.ts";

export interface Hit { channel: string; ts: string; root: string; host: string; from: string; participants: string[]; text: string }
/** Search indexes late, so each window starts this much earlier; `seen` drops what an earlier run stored. */
const OVERLAP_MS = 3_600_000;
const iso = (ts: string) => new Date(Number(ts) * 1000).toISOString();
const unquote = (s: string) => s.split("\n").map((l) => l.replace(/^> ?/, "")).join("\n").trim();
const cursorOf = (s: string | undefined) => /cursor `([^`]+)`/.exec(s ?? "")?.[1];

export function parseHits(raw: string): { hits: Hit[]; cursor?: string } {
  const r = JSON.parse(raw) as { results?: string; pagination_info?: string };
  if (typeof r.results !== "string") throw new Error("unexpected Slack search result");
  const blocks = r.results.split(/^### Result \d+ of \d+$/m).slice(1);
  const claimed = Number(/^## Messages \((\d+) results?\)$/m.exec(r.results)?.[1] ?? 0);
  if (claimed !== blocks.length) throw new Error(`Slack search reported ${claimed} results, read ${blocks.length}`);
  const hits = blocks.map((b): Hit => {
    const head = b.slice(0, b.indexOf("\nText:"));
    const link = /^Permalink: \[link\]\((https:\/\/[^/]+)\/archives\/([A-Z0-9]+)\/p(\d{10})(\d{6})(?:\?(?:[^)]*&)?thread_ts=(\d+\.\d+))?/m.exec(head);
    if (!link) throw new Error("a Slack search result has no permalink");
    const ts = `${link[3]}.${link[4]}`;
    return {
      host: link[1]!, channel: link[2]!, ts, root: link[5] ?? ts,
      from: /^From: .*\(ID: ([A-Z0-9]+)\)/m.exec(head)?.[1] ?? "",
      participants: [...(/^Participants: (.*)$/m.exec(head)?.[1] ?? "").matchAll(/\(ID: ([A-Z0-9]+)\)/g)].map((m) => m[1]!),
      text: unquote(b.slice(b.indexOf("\nText:") + 6).replace(/\n---\s*$/, "")),
    };
  });
  return { hits, cursor: cursorOf(r.pagination_info) };
}

export interface Message extends ThreadMessage { id: string }
export function parseThread(raw: string): { messages: Message[]; cursor?: string } {
  const r = JSON.parse(raw) as { messages?: string; pagination_info?: string };
  if (typeof r.messages !== "string") throw new Error("unexpected Slack thread result");
  const messages = r.messages.split(/^(?:=== THREAD PARENT MESSAGE ===|--- Reply \d+ of \d+ ---)$/m).slice(1).map((b): Message => {
    const m = /^\s*From: (.*?)(?: <+[^\n]*>+)? \(([A-Z0-9]*)\)[^\n]*\nTime: [^\n]*\nMessage TS: (\d+\.\d+)\n([\s\S]*)$/.exec(b);
    if (!m) throw new Error("unreadable Slack thread message");
    const body = m[4]!.split("\n").filter((l) => l.startsWith(">") && !/^> Thread: \d+ replies /.test(l)).join("\n");
    return { author: m[1]!.trim() || m[2]!, id: m[2]!, at: iso(m[3]!), text: unquote(body) };
  });
  return { messages, cursor: cursorOf(r.pagination_info) };
}

export async function collect(plan: CollectPlan, io: CollectIo): Promise<Collected> {
  const me = io.me[0];
  if (!me) throw new Error("my Slack ID is not configured (notify_slack_user)");
  const froms = [plan.recent_from, plan.backfill_from].filter((x): x is string => !!x).map((x) => Date.parse(x));
  const since = froms.length ? Math.min(...froms) - OVERLAP_MS : 0;
  const search = async (from: number, keywords: string[], filters: string, pages = Infinity, newestFirst = false) => {
    const out: Hit[] = [];
    let cursor: string | undefined;
    for (let n = 0; n < pages; n++) {
      const page = parseHits(await io.call("slack_search_public_and_private", {
        keywords, filters, natural_language_query: "", after: String(Math.floor(from / 1000)), include_bots: true, response_format: "detailed",
        include_context: false, sort: "timestamp", sort_dir: newestFirst ? "desc" : "asc", limit: 20, ...(cursor ? { cursor } : {}),
      }));
      out.push(...page.hits.filter((h) => Number(h.ts) * 1000 >= from));
      cursor = page.cursor;
      if (!cursor) break;
    }
    return out;
  };
  type Search = { why: string; person?: string; asked?: boolean; alert?: boolean; run: () => Promise<Hit[]> };
  const searches: Search[] = [];
  if (since) {
    searches.push({ why: "a DM or group DM with me", run: () => search(since, [], "with:me") });
    for (const id of io.me) searches.push({ why: "mentions me", run: () => search(since, [`<@${id}>`], `-from:<@${id}>`) });
  }
  if (plan.backfill_from) {
    searches.push({ why: "I wrote in it; a task only if I asked someone for something", asked: true, run: () => search(since, [], `from:<@${me}>`) });
    for (const p of plan.people) searches.push({ why: `mentions ${p.name}`, person: p.name, run: () => search(since, [`<@${p.id}>`], `-from:<@${p.id}>`) });
    for (const c of plan.alert_channels) searches.push({ why: "an alert channel", alert: true, run: () => search(since, [], `in:<#${c}>`) });
  }
  for (const k of plan.keywords) searches.push({ why: `matches the watched keyword ${k.q}`, run: () => search(Date.parse(k.after), [k.q], "", 2, true) });
  const found = await pooled(searches, 4, async (s) => ({ ...s, hits: await s.run() }));

  // Searches are in order of precedence: a thread that involves me is mine even when it also names someone else.
  const threads = new Map<string, { hit: Hit; search: Search; keys: string[] }>();
  for (const s of found) {
    for (const h of s.hits) {
      const key = `slack:${h.channel}:${h.ts}`;
      if (io.seen(key) || io.excluded(key) || (h.participants.length && h.participants.every((p) => io.me.includes(p)))) continue;
      const id = `${h.channel}:${h.root}`, t = threads.get(id);
      if (t) t.keys.push(key); else threads.set(id, { hit: h, search: s, keys: [key] });
    }
  }
  const read = async (channel: string, ts: string): Promise<Message[]> => {
    const all: Message[] = [];
    let cursor: string | undefined;
    do {
      const page = parseThread(await io.call("slack_read_thread", { channel_id: channel, message_ts: ts, limit: 1000, response_format: "detailed", ...(cursor ? { cursor } : {}) }));
      all.push(...page.messages);
      cursor = page.cursor;
    } while (cursor);
    return all;
  };
  const shape = (messages: Message[]) => {
    const others = messages.filter((m) => !io.me.includes(m.id));
    return { others, thread: messages.map(({ id, ...m }) => ({ ...m, author: io.me.includes(id) ? io.myName ?? id : m.author })) };
  };
  const items = await pooled([...threads.values()], 4, async ({ hit, search: s, keys }): Promise<CollectedItem> => {
    // An unreadable thread still goes in, without `thread`: that is not evidence of who it involves.
    const messages = await read(hit.channel, hit.root).catch(() => []);
    const { others, thread } = shape(messages), text = messages[0]?.text || hit.text;
    const named = (t: string) => [...t.matchAll(/<(?:@|!subteam\^)([A-Z0-9]+)/g)].some(([, id]) => !io.me.includes(id!));
    const must = s.asked ? messages.some((m) => io.me.includes(m.id) && named(m.text)) : s.alert;
    return {
      axis: s.asked ? "respond" : "review", ball: "triage", url: `${hit.host}/archives/${hit.channel}/p${hit.root.replace(".", "")}`,
      title: text.split("\n")[0]!.slice(0, 100), counterpart: others[0]?.author ?? "", activity: others.at(-1)?.at ?? iso(hit.ts), summary: text.slice(0, 300),
      prs: prLinks(messages.map((m) => m.text).join("\n")), ...(thread.length ? { thread } : {}), ...(s.person ? { for: s.person } : {}), judge: s.why, ...(must ? { must } : {}), seen: keys,
    };
  });
  // Replies that do not mention me reach no search, so my open threads are read again and go in when someone else has written since.
  const moved = await pooled(plan.watch, 4, async (url): Promise<CollectedItem | null> => {
    const m = /\/archives\/([A-Z0-9]+)\/p(\d{10})(\d{6})(?:\?(?:.*&)?thread_ts=(\d+\.\d+))?/.exec(url), known = io.known(url);
    if (!m || !known) return null;
    const ts = m[4] ?? `${m[2]}.${m[3]}`;
    if (threads.has(`${m[1]}:${ts}`) || io.excluded(`slack:${m[1]}:${ts}`)) return null;
    const messages = await read(m[1]!, ts).catch(() => []), { others, thread } = shape(messages), last = others.at(-1);
    if (!last || !(Date.parse(last.at) > Date.parse(known.activity))) return null;
    return { axis: known.axis, ball: "triage", url, title: messages[0]!.text.split("\n")[0]!.slice(0, 100), counterpart: last.author, activity: last.at, summary: messages[0]!.text.slice(0, 300), prs: prLinks(messages.map((x) => x.text).join("\n")), thread, judge: "an open task of mine with a new reply", must: true };
  });
  return { items: [...items, ...moved.filter((x) => x !== null)] };
}
