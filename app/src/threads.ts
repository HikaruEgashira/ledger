// Conversation bodies any source's sync reports (a Slack thread, a Jira comment trail, ...), kept for the sidebar preview.
// A source opts in by emitting `thread` in its SOURCE.md output; a thread no sync read stays absent, never guessed.
import type { Database } from "bun:sqlite";

export interface ThreadMessage { author: string; at: string; text: string }
export interface Thread { url: string; id: string; source: string; scope: string | null; messages: ThreadMessage[]; activity: string; fetched_at: string }

/** Messages as sync reported them; anything malformed rejects the whole thread rather than storing a guess. */
export function threadMessages(x: unknown): ThreadMessage[] | null {
  if (!Array.isArray(x) || !x.length) return null;
  const ok = x.every((m) => m && typeof m.author === "string" && typeof m.at === "string" && typeof m.text === "string");
  return ok ? x.map((m) => ({ author: m.author, at: m.at, text: m.text })) : null;
}

/** `id` is the task id `<source>:<scope>:<key>`; source and scope come from it, so every connector shares one table. */
export function upsertThread(db: Database, t: { url: string; id: string; messages: ThreadMessage[]; activity: string }, now: string): void {
  const [source, scope] = t.id.split(":");
  db.query(
    `INSERT INTO threads (url, id, source, scope, messages, activity, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (url) DO UPDATE SET id = excluded.id, source = excluded.source, scope = excluded.scope, messages = excluded.messages, activity = excluded.activity, fetched_at = excluded.fetched_at`,
  ).run(t.url, t.id, source, scope || null, JSON.stringify(t.messages), t.activity, now);
}

/** Every message known of a conversation, across the URL forms it was read under. */
export function readMessages(db: Database, id: string): ThreadMessage[] {
  return db.query<{ messages: string }, [string]>("SELECT messages FROM threads WHERE id = ?").all(id).flatMap((r) => JSON.parse(r.messages) as ThreadMessage[]);
}

export function readThread(db: Database, url: string): Thread | null {
  const r = db.query<Omit<Thread, "messages"> & { messages: string }, [string]>("SELECT * FROM threads WHERE url = ?").get(url);
  return r ? { ...r, messages: JSON.parse(r.messages) } : null;
}
