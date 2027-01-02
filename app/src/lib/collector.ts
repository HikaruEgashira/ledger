// What a connector's `skills/sources/<name>/collect.ts` exports: it reads the tool by script, and only what needs a judgment goes to a model.
import type { ThreadMessage } from "../threads.ts";

export interface CollectPlan {
  recent_from?: string;
  backfill_from?: string;
  keywords: { q: string; after: string }[];
  alert_channels: string[];
  people: { name: string; id: string }[];
  watch: string[];
  open?: string[];
}
export interface CollectedItem {
  axis: "review" | "respond";
  url: string;
  title: string;
  counterpart: string;
  activity: string;
  ball: "triage" | "mine" | "theirs" | "done";
  for?: string;
  summary?: string;
  prs?: string[];
  thread?: ThreadMessage[];
  /** Why it was found, for the model that decides whether it is a task and words it; absent = it goes in as it is. */
  judge?: string;
  /** Certain to be a task: the model words it but cannot leave it out. */
  must?: boolean;
  /** Messages it covers: once it is stored they are not collected again. */
  seen?: string[];
}
export interface Collected { items: CollectedItem[]; ended?: string[] }
export interface CollectIo {
  call(tool: string, args: Record<string, unknown>): Promise<string>;
  /** My ids in the tool, and the name my messages carry in stored threads. */
  me: string[];
  myName?: string;
  excluded(id: string): boolean;
  seen(key: string): boolean;
  /** The task this URL belongs to, if there is one. */
  known(url: string): { axis: "review" | "respond"; activity: string } | undefined;
}
export type Collector = (plan: CollectPlan, io: CollectIo) => Promise<Collected>;

/** Runs `work` over all items, a few at a time, in order of the input. */
export async function pooled<T, R>(items: T[], width: number, work: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await work(items[i]!); }
  }));
  return out;
}
export const prLinks = (text: string): string[] => [...new Set([...text.matchAll(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/g)].map((m) => m[0]))];
