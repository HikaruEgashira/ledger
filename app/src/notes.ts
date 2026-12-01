// Per-event one-line summaries written by the worker that read the item; the sidebar timeline lists them as they are.
// ledger never fetches item bodies itself: what the worker read stays with the worker, only its 1-line summary lands here.
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { sourceKey } from "./lib/sources.ts";
import type { SourceRule } from "../webui/sourcekey.ts";

export const NOTES_LOG = "logs/item-notes.log";
export const MAX_SUMMARY = 160;
export interface ItemNote {
  event: "ITEM_NOTE";
  url: string;
  /** When the event happened in the source (message posted, comment added), not when it was summarized. */
  at: string;
  source: string;
  summary: string;
}

// Credential shapes that must never reach a log; customer data cannot be detected here, so the worker prompt forbids it.
const SECRET = /\b(xox[abposr]-|gh[pousr]_|github_pat_|AKIA[0-9A-Z]{16}|sk-[A-Za-z0-9]{20}|eyJ[A-Za-z0-9_-]{10,}\.)|-----BEGIN /;

export function makeNote(url: string, at: string, summary: string, rules?: SourceRule[]): ItemNote {
  const id = rules ? sourceKey(url, rules) : sourceKey(url);
  if (!id) throw new Error(`not an item URL of any source: ${url}`);
  const t = Date.parse(at);
  if (!/^\d{4}-\d{2}-\d{2}T/.test(at) || Number.isNaN(t)) throw new Error(`--at must be ISO 8601: ${at}`);
  const line = summary.replace(/\s+/g, " ").trim();
  if (!line) throw new Error("--summary is empty");
  if (line.length > MAX_SUMMARY) throw new Error(`--summary must be one line of at most ${MAX_SUMMARY} chars (got ${line.length})`);
  if (SECRET.test(line)) throw new Error("--summary looks like it contains a credential; rewrite it without one");
  return { event: "ITEM_NOTE", url, at: new Date(t).toISOString(), source: id.slice(0, id.indexOf(":")), summary: line };
}

export function appendNote(root: string, note: ItemNote): void {
  const path = join(root, NOTES_LOG);
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, JSON.stringify(note) + "\n");
}

if (import.meta.main) {
  const [cmd, url, ...rest] = process.argv.slice(2);
  const opt = (k: string) => {
    const i = rest.indexOf(k);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  const at = opt("--at");
  const summary = opt("--summary");
  if (cmd !== "add" || !url || !at || !summary) {
    console.error('usage: notes.ts add <ITEM_URL> --at <ISO8601 of the event> --summary "<one line>"');
    process.exit(2);
  }
  try {
    appendNote(resolve(import.meta.dir, "../.."), makeNote(url, at, summary));
  } catch (e) {
    console.error(`error: ${(e as Error).message}`);
    process.exit(1);
  }
}
