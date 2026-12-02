// Chat: a card's linked Slack threads, shown verbatim from the local store; replies go out only from the dashboard's send button.
import type { Database } from "bun:sqlite";
import { resolve } from "node:path";
import { localConfig } from "./lib/org.ts";
import { oneShot, workerCommand } from "./lib/worker.ts";
import { groups, refKey, type TaskRow } from "./tasks.ts";

const ROOT = resolve(import.meta.dir, "../..");
export interface ChatMessage {
  ts: string;
  user: string;
  name: string;
  at: string;
  text: string;
}
export interface ChatThread {
  id: string;
  url: string;
  title: string;
  fetched_at: string | null;
  messages: ChatMessage[];
}

/** Slack task ids (slack:<channel>:<ts>) linked to a card: the card itself, its group, or tasks that link its PR. */
export function threadsFor(url: string, rows: TaskRow[]): TaskRow[] {
  const key = refKey(url);
  const hit = rows.filter((r) => r.url === url || r.id === url || (key && (r.id === key || (r.links ?? []).some((l) => refKey(l) === key))));
  const gs = groups(rows);
  const ids = new Set(hit.flatMap((r) => [r.id, ...(gs.has(r.id) ? [gs.get(r.id)!.primary, ...gs.get(r.id)!.members] : [])]));
  return rows.filter((r) => ids.has(r.id) && /^slack:[A-Z0-9]+:\d+\.\d+$/.test(r.id));
}
export const threadRef = (id: string) => {
  const m = /^slack:([A-Z0-9]+):(\d+\.\d+)$/.exec(id);
  if (!m) throw new Error(`not a slack thread: ${id}`);
  return { channel: m[1]!, ts: m[2]! };
};

/** Parses the Slack connector's thread text (From / Time / Message TS / "> " body) into messages, body kept as written. */
export function parseThread(text: string): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const block of text.split(/\n(?==== THREAD|--- Reply )/)) {
    const from = /^From: (.*) \(([A-Z0-9]+)\)$/m.exec(block);
    const ts = /^Message TS: (\d+\.\d+)$/m.exec(block);
    if (!from || !ts) continue;
    const at = /^Time: (.*)$/m.exec(block)?.[1] ?? "";
    const body: string[] = [];
    for (const l of block.slice(ts.index + ts[0].length).split("\n")) {
      if (!l.startsWith(">")) continue;
      if (/^> (Reactions|Thread): /.test(l)) continue;
      body.push(l.replace(/^> ?/, ""));
    }
    out.push({ ts: ts[1]!, user: from[2]!, name: from[1]!.replace(/\s*<[^>]*>$/, ""), at, text: body.join("\n").trim() });
  }
  return out;
}

export function chatSchema(db: Database): Database {
  db.exec(`
    CREATE TABLE IF NOT EXISTS chat_messages (thread TEXT NOT NULL, ts TEXT NOT NULL, user TEXT NOT NULL, name TEXT NOT NULL, at TEXT NOT NULL, text TEXT NOT NULL, PRIMARY KEY (thread, ts));
    CREATE TABLE IF NOT EXISTS chat_fetched (thread TEXT PRIMARY KEY, at TEXT NOT NULL);
  `);
  return db;
}
export function storeThread(db: Database, thread: string, msgs: ChatMessage[], now = new Date().toISOString()): void {
  const ins = db.query("INSERT OR REPLACE INTO chat_messages (thread, ts, user, name, at, text) VALUES (?, ?, ?, ?, ?, ?)");
  db.transaction(() => {
    for (const m of msgs) ins.run(thread, m.ts, m.user, m.name, m.at, m.text);
    db.query("INSERT OR REPLACE INTO chat_fetched (thread, at) VALUES (?, ?)").run(thread, now);
  })();
}
export function readThread(db: Database, row: Pick<TaskRow, "id" | "url" | "title">): ChatThread {
  const messages = db.query<ChatMessage, [string]>("SELECT ts, user, name, at, text FROM chat_messages WHERE thread = ? ORDER BY CAST(ts AS REAL)").all(row.id);
  const f = db.query<{ at: string }, [string]>("SELECT at FROM chat_fetched WHERE thread = ?").get(row.id);
  return { id: row.id, url: row.url, title: row.title, fetched_at: f?.at ?? null, messages };
}

type Event = { tool: string; input: Record<string, unknown>; result: string; error: boolean };
/** Tool calls and their raw results from a stream-json worker run; the model's own text is ignored. */
export function toolEvents(stdout: string): Event[] {
  const uses = new Map<string, { tool: string; input: Record<string, unknown> }>();
  const out: Event[] = [];
  for (const line of stdout.split("\n")) {
    let o: any;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    for (const c of o?.message?.content ?? []) {
      if (c?.type === "tool_use") uses.set(c.id, { tool: String(c.name), input: c.input ?? {} });
      if (c?.type === "tool_result" && uses.has(c.tool_use_id)) {
        const text = Array.isArray(c.content) ? c.content.map((x: any) => x?.text ?? "").join("") : String(c.content ?? "");
        out.push({ ...uses.get(c.tool_use_id)!, result: text, error: c.is_error === true });
      }
    }
  }
  return out;
}
/** Why a run made no tool call: the CLI's own error result only, never the model's text. */
export function failure(stdout: string): string {
  for (const line of stdout.split("\n").reverse()) {
    try {
      const o = JSON.parse(line);
      if (o?.type === "result") return o.is_error ? String(o.result ?? o.subtype).slice(0, 200) : "no tool call";
    } catch {}
  }
  return "no result";
}
const unwrap = (s: string): string => {
  try {
    const o = JSON.parse(s);
    return typeof o?.messages === "string" ? o.messages : s;
  } catch {
    return s;
  }
};

// The worker may reach only the one tool a call needs; its stdout never goes to a log.
function toolOnly(prompt: string, tool: string): string[] {
  const server = localConfig().chat_slack_mcp;
  if (typeof server !== "string" || !server) throw new Error("chat_slack_mcp is not set");
  const cmd = oneShot(workerCommand(), prompt, { model: "haiku", effort: "low" });
  const allow = `mcp__${server}__${tool}`;
  return [...cmd.slice(0, -2), "--allowedTools", allow, "--disallowedTools", "Bash,Edit,Write,Read,WebFetch,WebSearch,Agent", ...cmd.slice(-2)];
}
type Exec = (prompt: string, tool: string) => Promise<Event[]>;
async function run(prompt: string, tool: string): Promise<Event[]> {
  const p = Bun.spawn(toolOnly(prompt, tool), { cwd: ROOT, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  const out = await new Response(p.stdout).text();
  const code = await p.exited;
  const ev = toolEvents(out);
  if (!ev.length) throw new Error(`worker exit ${code}: ${failure(out)}`);
  return ev;
}

export async function fetchThread(db: Database, id: string, exec: Exec = run): Promise<number> {
  const { channel, ts } = threadRef(id);
  const ev = await exec(
    `Call slack_read_thread with channel_id ${channel}, message_ts ${ts}, limit 1000, response_format concise; if the result gives a cursor, call it again with that cursor until none remains. Then reply only: done`,
    "slack_read_thread",
  );
  const reads = ev.filter((e) => e.tool.endsWith("slack_read_thread") && !e.error);
  if (!reads.length) throw new Error(`thread read failed (${ev.map((e) => `${e.tool}${e.error ? ":error" : ""}`).join(", ") || "no call"})`);
  const msgs = reads.flatMap((e) => parseThread(unwrap(e.result)));
  storeThread(db, id, msgs);
  return msgs.length;
}

/** Posts exactly `text` as a reply in the thread; succeeds only if the tool was called with that text unchanged. */
export async function sendReply(db: Database, id: string, text: string, exec: Exec = run): Promise<void> {
  const body = text.trim();
  if (!body) throw new Error("empty message");
  const { channel, ts } = threadRef(id);
  const ev = await exec(
    `Call slack_send_message exactly once with channel_id ${channel}, thread_ts ${ts}, and message set to the "message" string of this JSON, unchanged: ${JSON.stringify({ message: body })}. Do not call anything else. Then reply only: done`,
    "slack_send_message",
  );
  const sent = ev.filter((e) => e.tool.endsWith("slack_send_message"));
  if (sent.length !== 1 || sent[0]!.error) throw new Error("send failed");
  if (sent[0]!.input.message !== body || sent[0]!.input.thread_ts !== ts || sent[0]!.input.channel_id !== channel) throw new Error("sent message differs from the form");
  await fetchThread(db, id, exec).catch(() => 0);
}

/** One DM to `user` with exactly `text`, for notices that must not wait on a server round trip; true only if it went out unchanged. */
export function dmSync(user: string, text: string): boolean {
  const argv = toolOnly(`Call slack_send_message exactly once with channel_id ${user} and message set to the "message" string of this JSON, unchanged: ${JSON.stringify({ message: text })}. Do not call anything else. Then reply only: done`, "slack_send_message");
  const r = Bun.spawnSync(argv, { cwd: ROOT, stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 5 * 60_000 });
  const sent = toolEvents(r.stdout.toString()).filter((e) => e.tool.endsWith("slack_send_message"));
  return sent.length === 1 && !sent[0]!.error && sent[0]!.input.message === text;
}
