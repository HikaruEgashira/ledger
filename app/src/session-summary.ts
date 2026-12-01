// Agentic summary of a finished worker session: resume the same session right after it exits, while the prompt
// cache is still warm, and let the agent summarize its own work. Same flags and model as the run so the cached
// prefix is reused. Opt-in with session_summary = true.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface Summary {
  url: string;
  session_id: string;
  at: string;
  text: string;
}

export const summaryPath = (root: string, url: string) =>
  join(root, "logs/summaries", new Bun.CryptoHasher("sha1").update(url).digest("hex") + ".json");

export const SUMMARY_PROMPT =
  "このセッションはここで終了しました。ツールは使わず、外部への書き込みや追加の作業も行わずに、ここまでの作業をこの項目の担当者向けに要約してください。" +
  "形式: 1行目に結論を1文。続けて「- 」で始まる箇条書きを最大6点（やったこと / 判断と根拠 / 残っている課題 / 次に人がすべきこと）。" +
  "事実だけを書き、未確認のことは未確認と書く。日本語。";

/** Pin a session id on the worker command (inserted before the trailing -p <prompt>). */
export function withSessionId(args: string[], sessionId: string): string[] {
  const i = args.lastIndexOf("-p");
  if (i < 0) return args;
  return [...args.slice(0, i), "--session-id", sessionId, ...args.slice(i)];
}

/** The worker's own argv with its prompt swapped for a summary turn on the resumed session. */
export function summaryCommand(workerArgs: string[], sessionId: string): string[] | null {
  const i = workerArgs.lastIndexOf("-p");
  if (i < 0) return null;
  const out: string[] = [];
  const head = workerArgs.slice(0, i);
  for (let k = 0; k < head.length; k++) {
    const a = head[k]!;
    if (a === "--output-format" || a === "--session-id") k++;
    else if (a !== "--verbose") out.push(a);
  }
  return [...out, "--resume", sessionId, "--max-turns", "2", "--output-format", "json", "-p", SUMMARY_PROMPT];
}

export function parseSummary(stdout: string): string | null {
  try {
    const d = JSON.parse(stdout.trim().split("\n").at(-1) ?? "");
    return !d.is_error && typeof d.result === "string" && d.result.trim() ? d.result.trim() : null;
  } catch {
    return null;
  }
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
