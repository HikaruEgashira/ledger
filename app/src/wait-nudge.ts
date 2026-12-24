// A worker (or a delegate) that ends its turn declaring it will wait for a notification leaves work undone: nothing
// wakes it again. This detects that ending and words the one push back.
import { events } from "./lib/runner.ts";
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** The prompt of the one resume. It never tells the worker to sleep: the user forbade it (2026-11-29, 12-02, 12-07). */
export const NUDGE =
  "前のターンは「待つ」と書いて終わった。監視 (watch_pull_request、Monitor、run_in_background) を登録済みなら、そのまま終えてよい。登録していなければ通知は届かない。sleep は使わず、`gh run watch <run-id> --exit-status` か Monitor で CI・merge・deploy の結果を受け、作業を DoD (merge、deploy、本番での確認) まで続けよ。最後に PR の URL と CI の状態を書け。";

// A wait stated as the plan for after this turn: Japanese and English forms seen in delegate endings.
const WAIT = new RegExp(
  [
    "(通知|完了|結果|返信|返事|応答|レビュー|承認|CI|check|merge|マージ|deploy|デプロイ|反映)[^。\\n]{0,12}を?待(つ|ちます|っています|っている|ちましょう)",
    "待ち(です|ます|の状態|になります)",
    "お返事待ち",
    "待機(します|中)",
    "\\bwaiting (for|on)\\b",
    "\\b(will|I'll|I will|let's) wait\\b",
    "\\bwait(ing)? until\\b",
    "\\bonce (it|ci|the checks?|the build|the deploy)[^.\\n]{0,20}(finish|complete|pass)",
  ].join("|"),
  "i",
);
const PR_URL = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/;
const CI_STATE = /(\bCI\b|checks?|チェック)[^\n]{0,60}(pass|passed|green|success|succeeded|SUCCESS|fail|failed|failure|red|成功|通過|緑|失敗|赤)/i;

/** The end of the message: a wait mentioned early and done later is not an ending on a wait. */
const tail = (text: string, n = 400) => text.slice(-n);
export const endsWaiting = (text: string): boolean => WAIT.test(tail(text.trim()));
/** DoD evidence: a pull request URL and a CI state in the same message. */
export const hasDodEvidence = (text: string): boolean => PR_URL.test(text) && CI_STATE.test(text);
/** Push back only on a wait ending that carries no evidence of the work being finished. */
export const needsNudge = (text: string): boolean => !!text.trim() && endsWaiting(text) && !hasDodEvidence(text);

/** The final message of one session in a log shared by many workers; without a session, of the whole output. */
export function finalMessage(log: string, sessionId?: string): string {
  return events(log).findLast((e) => e.message?.trim() && (!sessionId || e.session === sessionId))?.message ?? "";
}

// Claude Code Stop hook (T3 delegates and any other Claude session): block the stop once when the last message ends
// on a wait with no DoD evidence. `stop_hook_active` is set on the turn the block caused, so it never loops.
// Claude Code labels every Stop block "stop hook problem" (notification key stop-hook-error), so a block is shown to the
// person as a problem even when it worked. Block only where there is work to carry to a DoD: a session outside any git
// work tree (a chat in ~/Library/Caches, a one-off `claude -p`) has no PR to finish and gets no block.
export const inWorkTree = (cwd: string | undefined): boolean => {
  if (!cwd) return true;
  for (let d = resolve(cwd); ; d = dirname(d)) {
    if (existsSync(join(d, ".git"))) return true;
    if (dirname(d) === d) return false;
  }
};

/** The last `bytes` of a file: transcripts reach hundreds of MB and the hook has 10 s. */
function readTail(path: string, bytes = 2_000_000): string {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const n = Math.min(size, bytes);
    const buf = Buffer.alloc(n);
    readSync(fd, buf, 0, n, size - n);
    return buf.toString("utf8");
  } finally {
    closeSync(fd);
  }
}

export function stopHook(input: { stop_hook_active?: boolean; transcript_path?: string; last_assistant_message?: string; cwd?: string }): { decision: "block"; reason: string } | null {
  if (input.stop_hook_active || !inWorkTree(input.cwd)) return null;
  let text = input.last_assistant_message ?? "";
  if (!text && input.transcript_path) {
    try {
      for (const line of readTail(input.transcript_path).split("\n")) {
        try {
          const e = JSON.parse(line);
          if (e.type !== "assistant") continue;
          const t = (e.message?.content ?? []).filter((c: any) => c?.type === "text").map((c: any) => c.text).join("\n");
          if (t.trim()) text = t;
        } catch {}
      }
    } catch {}
  }
  return needsNudge(text) ? { decision: "block", reason: NUDGE } : null;
}

if (import.meta.main) {
  const [cmd] = process.argv.slice(2);
  const raw = await Bun.stdin.text();
  if (cmd === "stop-hook") {
    let input: any = {};
    try {
      input = JSON.parse(raw || "{}");
    } catch {}
    const out = stopHook(input);
    if (out) {
      // Same metric file as the queue's: wait endings per day, whichever runner caught them.
      try {
        const { append } = await import("./lib/store.ts");
        const { STATE_ROOT } = await import("./lib/paths.ts");
        append(join(STATE_ROOT, "wait_declared"), { event: "WAIT_DECLARED", source: "stop-hook", outcome: "resumed", session: input.session_id, cwd: input.cwd, at: new Date().toISOString() });
      } catch {}
      console.log(JSON.stringify(out));
    }
    process.exit(0);
  }
  if (cmd === "check") process.exit(needsNudge(raw) ? 1 : 0);
  console.error("usage: wait-nudge.ts {check|stop-hook} < input");
  process.exit(2);
}
