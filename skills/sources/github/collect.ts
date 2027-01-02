// Collects what SOURCE.md "Collect" describes: PRs that ask a watched person, by login, for a review.
import { join } from "node:path";
import { type CollectIo, type Collected, type CollectedItem, type CollectPlan } from "../../../app/src/lib/collector.ts";

export async function collect(plan: CollectPlan, io: CollectIo): Promise<Collected> {
  const items: CollectedItem[] = [];
  if (!plan.backfill_from) return { items };
  for (const p of plan.people) {
    const run = Bun.spawn([process.execPath, join(import.meta.dir, "../../../app/src/review-requests.ts"), "direct", p.id], { stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
    if (code !== 0) throw new Error(`review-requests direct: ${err.trim().slice(-300)}`);
    for (const line of out.split("\n").filter((l) => l.startsWith("{"))) {
      const r = JSON.parse(line), author = typeof r.author === "string" ? r.author : r.author?.login ?? "";
      const known = io.known(r.url);
      if (known && !(Date.parse(r.updatedAt) > Date.parse(known.activity))) continue;
      items.push({ axis: "review", url: r.url, title: r.title ?? "", counterpart: author, activity: r.updatedAt, ball: "mine", for: p.name, summary: r.title ?? "" });
    }
  }
  return { items };
}
