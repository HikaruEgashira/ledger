// Writes every docs figure: `bun run diagram`. Edit the specs, never the SVGs.
import { join } from "node:path";
import { overview } from "./overview.ts";
import { render, type Spec } from "./render.ts";
import { drift, reviewStates } from "./review-states.ts";

const DOCS = join(import.meta.dir, "../../../docs");

/** Output path (from the repo's docs dir) for each spec. */
export const FIGURES: Record<string, Spec> = {
  "review-state-machine.svg": reviewStates,
  "images/overview.svg": overview,
};

export const figurePath = (name: string) => join(DOCS, name);

if (import.meta.main) {
  const { missing, unknown } = drift();
  if (missing.length || unknown.length) {
    console.error(`review states out of sync with ALL_STATUSES: missing ${missing.join(", ") || "-"}; unknown ${unknown.join(", ") || "-"}`);
    process.exit(1);
  }
  for (const [name, spec] of Object.entries(FIGURES)) {
    await Bun.write(figurePath(name), render(spec));
    console.log(`wrote docs/${name}`);
  }
}
