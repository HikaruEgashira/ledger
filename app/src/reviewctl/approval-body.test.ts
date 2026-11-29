import { expect, test } from "bun:test";
import { approvalBody } from "./core.ts";

const artifact = (notes: string) => ({
  notes,
  coverage: { tests: "pass", test_evidence: ["CI の Verify が成功"] },
});

test("the summary is the first sentence of notes", () => {
  expect(approvalBody(artifact("検出範囲が広がります。権限への影響はない。"), {})).toBe(
    "LGTMです。\n- 検出範囲が広がります\n- CI の Verify が成功",
  );
  expect(approvalBody(artifact("The rule reads the action that runs. No other change."), {})).toBe(
    "LGTMです。\n- The rule reads the action that runs\n- CI の Verify が成功",
  );
});

test("a .. in a long first sentence does not end the summary", () => {
  const sentence = "path が .. で repository の外へ出る uses を読みます" + "あ".repeat(260);
  const body = approvalBody(artifact(sentence + "。権限への影響はない。"), {});
  const summary = body.split("\n")[1];
  expect(summary.startsWith("- path が .. で repository の外へ出る uses を読みます")).toBe(true);
  expect(summary.endsWith("…")).toBe(true);
  expect([...summary].length).toBe(242);
});
