import { describe, expect, it } from "bun:test";
import { parseSummary, shouldSummarize, SUMMARY_PROMPT, summaryCommand, withSessionId } from "./session-summary.ts";

const SID = "11111111-2222-3333-4444-555555555555";
const worker = ["/usr/bin/env", "wrapper", "--", "claude", "--model", "sonnet", "--permission-mode", "auto", "--output-format", "stream-json", "--verbose", "-p", "review https://x/pull/1"];

describe("withSessionId", () => {
  it("pins the session before the trailing prompt", () =>
    expect(withSessionId(worker, SID).slice(-4)).toEqual(["--session-id", SID, "-p", "review https://x/pull/1"]));
  it("leaves a command without -p alone", () => expect(withSessionId(["claude"], SID)).toEqual(["claude"]));
});

describe("summaryCommand", () => {
  it("resumes with the worker's own model and permission flags and a JSON summary turn", () => {
    expect(summaryCommand(withSessionId(worker, SID), SID)).toEqual([
      "/usr/bin/env", "wrapper", "--", "claude", "--model", "sonnet", "--permission-mode", "auto",
      "--resume", SID, "--max-turns", "2", "--output-format", "json", "-p", SUMMARY_PROMPT,
    ]);
  });
  it("resumes a Codex session with its positional prompt", () => {
    const cmd = ["codex", "exec", "--json", "--approve-for-me", "task"];
    expect(summaryCommand(cmd, SID)).toEqual(["codex", "exec", "--disable", "apps", "--json", "--approve-for-me", "resume", SID, SUMMARY_PROMPT]);
    expect(summaryCommand([...cmd.slice(0, -1), "resume", SID, "continue"], SID))
      .toEqual(["codex", "exec", "--disable", "apps", "--json", "--approve-for-me", "resume", SID, SUMMARY_PROMPT]);
  });
});

describe("parseSummary", () => {
  it("takes the result of the final JSON line", () =>
    expect(parseSummary('noise\n{"type":"result","is_error":false,"result":" 結論\\n- a "}\n')).toBe("結論\n- a"));
  it("reads the final Codex agent message", () => expect(parseSummary('{"type":"item.completed","item":{"type":"agent_message","text":"要約"}}')).toBe("要約"));
  it("rejects errors, empty results and non-JSON", () => {
    expect(parseSummary('{"is_error":true,"result":"x"}')).toBeNull();
    expect(parseSummary('{"is_error":false,"result":"  "}')).toBeNull();
    expect(parseSummary("oops")).toBeNull();
  });
});

describe("shouldSummarize", () => {
  it("summarizes only successful worker sessions", () => {
    expect(shouldSummarize(0)).toBe(true);
    expect(shouldSummarize(1)).toBe(false);
    expect(shouldSummarize(null)).toBe(false);
  });
});
