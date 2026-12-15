// Agentic summary of a finished worker session: resume the same session right after it exits, while the prompt
// cache is still warm, and let the agent summarize its own work. Same flags and model as the run so the cached
// prefix is reused. Opt-in with session_summary = true.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { events, runnerFor } from "./lib/runner.ts";

export interface Summary {
  url: string;
  session_id: string;
  at: string;
  text: string;
}

export const summaryPath = (root: string, url: string) =>
  join(root, "logs/summaries", new Bun.CryptoHasher("sha1").update(url).digest("hex") + ".json");

export const shouldSummarize = (exitCode: number | null): boolean => exitCode === 0;

export const SUMMARY_PROMPT =
  "このセッションはここで終了しました。ツールは使わず、外部への書き込みや追加の作業も行わずに、ここまでの作業をこの項目の担当者向けに要約してください。" +
  "形式: 1行目に結論を1文。続けて「- 」で始まる箇条書きを最大6点（やったこと / 判断と根拠 / 残っている課題 / 次に人がすべきこと）。" +
  "事実だけを書き、未確認のことは未確認と書く。日本語。";

/** Pin a session id where the runner accepts one; otherwise the runner reports its own id in the stream. */
export const withSessionId = (args: string[], sessionId: string): string[] => runnerFor(args).pin(args, sessionId) ?? args;

/** The worker's own argv with its prompt swapped for a summary turn on the resumed session. */
export function summaryCommand(workerArgs: string[], sessionId: string): string[] | null {
  const cmd = runnerFor(workerArgs).resume(workerArgs, sessionId, SUMMARY_PROMPT, { final: true });
  return cmd === workerArgs ? null : cmd;
}

/** The agent's last message of a successful summary turn. */
export function parseSummary(stdout: string): string | null {
  const es = events(stdout.trim());
  if (es.some((e) => e.result?.error)) return null;
  const text = es.findLast((e) => e.message !== undefined)?.message?.trim();
  return text || null;
}

export async function summarize(root: string, url: string, workerArgs: string[], sessionId: string, env: Record<string, string | undefined>): Promise<void> {
  const cmd = summaryCommand(workerArgs, sessionId);
  if (!cmd) return;
  try {
    const p = Bun.spawn(cmd, { cwd: root, env, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
    const text = code === 0 ? parseSummary(out) : null;
    if (!text) return void console.log(JSON.stringify({ event: "SUMMARY_FAILED", url, exit_code: code, at: new Date().toISOString() }));
    const path = summaryPath(root, url);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, JSON.stringify({ url, session_id: sessionId, at: new Date().toISOString(), text } satisfies Summary));
    console.log(JSON.stringify({ event: "SUMMARY_WRITTEN", url, at: new Date().toISOString() }));
  } catch (e) {
    console.error(`error: summary ${url}: ${(e as Error).message}`);
  }
}

export function readSummary(root: string, url: string): Summary | null {
  const path = summaryPath(root, url);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Summary;
  } catch {
    return null;
  }
}
