#!/usr/bin/env bun
// How long a question stays on the human, from the answer histories and the questions still open.
import { pendingDecisions, readAuthored, readDecisions, readDispatched, readHistory } from "./authored-prs.ts";
import { week } from "./escalation.ts";
import * as store from "./lib/store.ts";
import { historyPath, pendingTasks, readTasks, TASK_LEDGER } from "./tasks.ts";

export interface Answer {
  id?: string;
  url?: string;
  at: string;
  asked_at?: string;
  by?: "human" | "auto";
}
export interface Asked {
  ref: string;
  asked_at?: string;
}
const hours = (ms: number) => Math.round(ms / 360_000) / 10;
/** How long questions stay on the human: per ISO week of the answer, and the age of each one still open.
 * The first answer ends the human's turn, Hold included. Auto-decided questions, questions withdrawn without an answer
 * and those asked before the time was recorded have no human wait to measure. */
export function waits(answers: Answer[], open: Asked[], now = Date.now()) {
  const first = new Map<string, Answer>();
  for (const a of answers) {
    const key = JSON.stringify([a.id ?? a.url, a.asked_at]);
    if (!a.asked_at || !(Date.parse(a.at) >= Date.parse(a.asked_at))) continue;
    const seen = first.get(key);
    if (!seen || a.at < seen.at) first.set(key, a);
  }
  const byWeek: Record<string, number[]> = {};
  for (const a of first.values()) if (a.by !== "auto") (byWeek[week(a.at)] ??= []).push(Date.parse(a.at) - Date.parse(a.asked_at!));
  const weeks = Object.fromEntries(Object.entries(byWeek).sort(([a], [b]) => a.localeCompare(b)).map(([w, ms]) => {
    ms.sort((a, b) => a - b);
    const median = (ms[(ms.length - 1) >> 1]! + ms[ms.length >> 1]!) / 2;
    return [w, { answered: ms.length, median_wait_h: hours(median), max_wait_h: hours(ms.at(-1)!) }];
  }));
  const waiting = open.flatMap((o) => (o.asked_at && Number.isFinite(Date.parse(o.asked_at)) ? [{ ref: o.ref, asked_at: o.asked_at, wait_h: hours(now - Date.parse(o.asked_at)) }] : []))
    .sort((a, b) => b.wait_h - a.wait_h);
  return { weeks, open: waiting };
}

if (import.meta.main) {
  const open: Asked[] = [
    ...pendingDecisions(readAuthored(), readDispatched(), readDecisions()).filter((d) => !d.held).map((d) => ({ ref: d.url, asked_at: d.asked_at })),
    ...pendingTasks(readTasks()).filter((t) => !t.held).map((t) => ({ ref: t.id, asked_at: t.asked_at })),
  ];
  console.log(JSON.stringify(waits([...readHistory(), ...store.rows<Answer>(historyPath(TASK_LEDGER))], open), null, 1));
}
