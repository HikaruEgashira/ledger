import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { FIGURES, figurePath } from "./build.ts";
import { dangling, render } from "./render.ts";
import { drift } from "./review-states.ts";

test("review states draw every status core knows, and nothing else", () => {
  expect(drift()).toEqual({ missing: [], unknown: [] });
});

for (const [name, spec] of Object.entries(FIGURES)) {
  test(`${name}: every edge joins drawn nodes`, () => {
    expect(dangling(spec)).toEqual([]);
  });
  test(`${name}: the committed SVG matches its spec (run \`bun run diagram\`)`, () => {
    expect(readFileSync(figurePath(name), "utf8")).toBe(render(spec));
  });
}
