import { describe, expect, test } from "bun:test";
import { finalMessage, needsNudge, stopHook } from "./wait-nudge.ts";

describe("wait-nudge", () => {
  test("a turn that ends on a wait without evidence is pushed back", () => {
    expect(needsNudge("PR を作成した。CI の完了通知を待ちます。")).toBe(true);
    expect(needsNudge("Opened the PR. I'll wait for the checks to finish.")).toBe(true);
    expect(needsNudge("subagent に委任した。完了を待っています")).toBe(true);
    expect(needsNudge("Waiting for CI.")).toBe(true);
  });
  test("evidence of the DoD or no wait at the end lets it stop", () => {
    expect(needsNudge("https://github.com/o/r/pull/3 を merge した。CI は success。通知を待つ必要は無い")).toBe(false);
    expect(needsNudge("通知を待つ方式をやめ、/bin/sleep で確かめた。\n" + "x".repeat(500) + "\n完了した。")).toBe(false);
    expect(needsNudge("")).toBe(false);
  });
  test("final message of one session in an interleaved stream-json log", () => {
    const log = [
      { type: "assistant", session_id: "a", message: { content: [{ type: "text", text: "mine" }] } },
      { type: "result", session_id: "b", result: "other" },
      { type: "result", session_id: "a", result: "CI を待ちます" },
    ].map((x) => JSON.stringify(x)).join("\n") + "\nnot json";
    expect(finalMessage(log, "a")).toBe("CI を待ちます");
    expect(finalMessage(log, "c")).toBe("");
  });
  test("the stop hook blocks once", () => {
    expect(stopHook({ last_assistant_message: "deploy の完了を待ちます" })?.decision).toBe("block");
    expect(stopHook({ stop_hook_active: true, last_assistant_message: "deploy の完了を待ちます" })).toBeNull();
    // Outside a git work tree there is no PR to finish: no block, so no "stop hook problem" notification.
    expect(stopHook({ cwd: "/", last_assistant_message: "deploy の完了を待ちます" })).toBeNull();
    expect(stopHook({ cwd: import.meta.dir, last_assistant_message: "deploy の完了を待ちます" })?.decision).toBe("block");
  });
});
