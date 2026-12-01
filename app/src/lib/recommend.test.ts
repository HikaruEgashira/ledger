import { expect, test } from "bun:test";
import { requireRecommendation } from "./recommend.ts";

test("a dispatch marks one recommended option or says why none", () => {
  expect(() => requireRecommendation(["A", "B"])).toThrow("推奨");
  expect(() => requireRecommendation(["A（推奨）", "B(推奨)"])).toThrow("at most one");
  expect(() => requireRecommendation(["A", "B"], " ")).toThrow();
  requireRecommendation(["A（推奨）", "B"]);
  requireRecommendation(["A", "B"], "人選なので推奨できない");
});
