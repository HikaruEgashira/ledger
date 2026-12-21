import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { drift, EDGES, GROUP, NODES, render } from "./state-diagram.ts";

test("draws every status core knows, and nothing else", () => {
  expect(drift()).toEqual({ missing: [], unknown: [] });
});

test("every edge joins drawn nodes", () => {
  const ids = new Set([...NODES.map((n) => n.id), GROUP]);
  for (const e of EDGES) expect([ids.has(e.from), ids.has(e.to)]).toEqual([true, true]);
});

test("the committed SVG matches the data", () => {
  expect(readFileSync(join(import.meta.dir, "../../docs/review-state-machine.svg"), "utf8")).toBe(render());
});
