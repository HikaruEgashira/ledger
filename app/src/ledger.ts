import { ACTIVE_STATUSES as ACTIVE, ALL_STATUSES as ALL, toReviewCard } from "../../packages/core/src/index.ts";
import { readFileSync, existsSync } from "node:fs";
import * as store from "./lib/store.ts";
import { org } from "./lib/org.ts";
import type { Card } from "../webui/dashboard.ts";

export const SCHEMA_VERSION = 1;
export const ACTIVE_STATUSES = new Set<string>(ACTIVE);
export const ALL_STATUSES = new Set<string>(ALL);
const PR_URL_RE =
  /^https:\/\/github\.com\/(?<owner>[^/]+)\/(?<repo>[^/]+)\/pull\/(?<number>[1-9][0-9]*)\/?$/;
const REQUIRED = [
  "schema_version",
  "repository",
  "pr_number",
  "url",
  "status",
  "priority",
  "added_at",
];

export type Row = Record<string, any>;

export class LedgerError extends Error {}

export function parsePrUrl(url: string): [string, number] {
  const m = PR_URL_RE.exec(url);
  if (!m?.groups) throw new LedgerError(`invalid GitHub pull request URL: ${url}`);
  if (m.groups.owner !== org())
    throw new LedgerError(`this agent is restricted to ${org()} pull requests`);
  return [`${m.groups.owner}/${m.groups.repo}`, Number(m.groups.number)];
}

export function validateRow(row: unknown, where = "ledger row"): asserts row is Row {
  if (typeof row !== "object" || row === null || Array.isArray(row))
    throw new LedgerError(`${where}: row must be an object`);
  const r = row as Row;
  const missing = REQUIRED.filter((k) => !(k in r)).sort();
  if (missing.length) throw new LedgerError(`${where}: missing fields: ${missing.join(", ")}`);
  const [repository, number] = parsePrUrl(r.url);
  if (r.schema_version !== SCHEMA_VERSION)
    throw new LedgerError(`${where}: unsupported schema_version`);
  if (r.repository !== repository || r.pr_number !== number)
    throw new LedgerError(`${where}: repository or pr_number does not match URL`);
  if (!ALL_STATUSES.has(r.status)) throw new LedgerError(`${where}: invalid status: ${r.status}`);
}

export function parseLedger(text: string, path = "ledger"): Row[] {
  const rows: Row[] = [];
  text.split("\n").forEach((raw, i) => {
    if (!raw.trim()) return;
    let row: unknown;
    try {
      row = JSON.parse(raw);
    } catch (e) {
      throw new LedgerError(`${path}:${i + 1}: invalid JSON: ${(e as Error).message}`);
    }
    validateRow(row, `${path}:${i + 1}`);
    rows.push(row);
  });
  if (new Set(rows.map((r) => r.url)).size !== rows.length)
    throw new LedgerError(`${path}: duplicate pull request URL`);
  return rows;
}

export function readLedger(path: string): Row[] {
  const text = store.readText(path);
  return text === null ? [] : parseLedger(text, path);
}

export function toCard(row: Row): Card {
  const { kind, queue, ...card } = toReviewCard(row);
  return card;
}
