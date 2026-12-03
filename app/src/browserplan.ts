// The structured hand-off hikaevi writes into an issue labeled factory:needs-browser (gh-intel/hikaevi#1415):
// a fenced ```browser-steps JSON block with the start URL, the steps, and how to verify the end state by the API.
import { exec } from "./lib/util.ts";

export type Step =
  | { op: "read" }
  | { op: "goto"; url: string }
  | { op: "click"; text: string }
  | { op: "fill"; selector: string; value: string }
  | { op: "expect"; text: string };
/** A GET on the GitHub REST API (path relative to api.github.com), an optional jq filter, and the text its output must contain. */
export type Verify = { api: string; jq?: string; expect: string };
export type Plan = { goal: string; start: string; steps: Step[]; verify?: Verify; approved?: string[] };

const FENCE = /```browser-steps\s*\n([\s\S]*?)\n```/;
/** Steps the owner approves on the ledger first unless the plan lists that exact text in `approved`. */
export const RISKY = /delete|remove|transfer|make public|public にする|削除|移管|billing|upgrade|purchase|課金|revoke|uninstall|suspend/i;

/** Parse and validate the block. Returns the plan, or the list of what is missing (to comment back). */
export function parsePlan(body: string): { plan?: Plan; missing: string[] } {
  const m = FENCE.exec(body ?? "");
  if (!m) return { missing: ["a ```browser-steps JSON block (goal, start, steps, verify)"] };
  let raw: any;
  try {
    raw = JSON.parse(m[1]!);
  } catch (e: any) {
    return { missing: [`valid JSON in the browser-steps block (${String(e?.message ?? e).slice(0, 120)})`] };
  }
  const missing: string[] = [];
  if (typeof raw?.goal !== "string" || !raw.goal.trim()) missing.push("goal");
  if (typeof raw?.start !== "string" || !/^https:\/\//.test(raw.start)) missing.push("start (https URL)");
  const steps: Step[] = [];
  for (const [i, s] of (Array.isArray(raw?.steps) ? raw.steps : []).entries()) {
    const ok =
      s?.op === "read" ||
      (s?.op === "goto" && typeof s.url === "string") ||
      (s?.op === "click" && typeof s.text === "string" && s.text.trim()) ||
      (s?.op === "fill" && typeof s.selector === "string" && typeof s.value === "string") ||
      (s?.op === "expect" && typeof s.text === "string" && s.text.trim());
    if (!ok) missing.push(`steps[${i}]: op read | goto{url} | click{text} | fill{selector,value} | expect{text}`);
    else steps.push(s);
  }
  let verify: Verify | undefined;
  if (raw?.verify !== undefined) {
    const v = raw.verify;
    if (typeof v?.api !== "string" || !/^\/?[A-Za-z0-9_.\-\/?=&%]+$/.test(v.api) || /^https?:/.test(v.api)) missing.push("verify.api (a GitHub REST path)");
    else if (typeof v.expect !== "string" || !v.expect) missing.push("verify.expect");
    else verify = { api: v.api.replace(/^\//, ""), jq: typeof v.jq === "string" ? v.jq : undefined, expect: v.expect };
  }
  if (!verify && !steps.some((s) => s.op === "expect")) missing.push("verify {api, jq, expect} or an expect step");
  if (missing.length) return { missing };
  const approved = Array.isArray(raw.approved) ? raw.approved.filter((x: unknown) => typeof x === "string") : [];
  return { plan: { goal: raw.goal.trim(), start: raw.start, steps, verify, approved }, missing };
}

/** A step that changes something irreversibly or costs money, not approved by name in the plan. */
export function riskyStep(s: Step, approved: string[] = []): boolean {
  if (s.op !== "click") return false;
  return RISKY.test(s.text) && !approved.includes(s.text);
}

/** GET only: the verification never writes. */
export function verifyPlan(v: Verify, run = exec): { ok: boolean; output: string } {
  const args = ["gh", "api", "-X", "GET", v.api, ...(v.jq ? ["--jq", v.jq] : [])];
  const r = run(args, { timeoutMs: 60_000 });
  const output = (r.code === 0 ? r.stdout : r.stderr).trim().slice(0, 2000);
  return { ok: r.code === 0 && output.includes(v.expect), output };
}

export const EVIDENCE_MARKER = "<!-- ledger-browser-done -->";
export function evidenceComment(o: { plan: Plan; finalUrl: string; pageExcerpt: string; verify?: { ok: boolean; output: string }; humanSec: number; totalSec: number }): string {
  const v = o.plan.verify;
  return [
    EVIDENCE_MARKER,
    `ledger がこの Mac の Firefox (利用者のログイン済みセッション) で手順を実行した。`,
    "",
    `- 目的: ${o.plan.goal}`,
    `- 最後の URL: ${o.finalUrl}`,
    `- 手順: ${o.plan.steps.map((s) => s.op + ("text" in s ? `「${s.text}」` : "url" in s ? ` ${s.url}` : "selector" in s ? ` ${s.selector}` : "")).join(" → ") || "(open のみ)"}`,
    `- 所要: ${o.totalSec} 秒 (うち人の番 ${o.humanSec} 秒)`,
    ...(v && o.verify
      ? ["", `API での確認: \`gh api ${v.api}${v.jq ? ` --jq '${v.jq}'` : ""}\` に \`${v.expect}\` が${o.verify.ok ? "含まれる" : "含まれない"}`, "```", o.verify.output, "```"]
      : []),
    "",
    "<details><summary>画面の抜粋</summary>",
    "",
    "```",
    o.pageExcerpt.slice(0, 1500).replace(/```/g, "ʼʼʼ"),
    "```",
    "</details>",
  ].join("\n");
}

// --- Cloudflare login ---------------------------------------------------------------
// Firefox with remote debugging fails Cloudflare's login (OAuth returns `invalid state`), Cloudflare Access in front of
// an org's SSO included. The owner logs in with a normal launch; the session survives a relaunch with BiDi.
export const cloudflareLogin = (url: string) => {
  try {
    const h = new URL(url).hostname;
    return h === "dash.cloudflare.com" || h.endsWith(".cloudflareaccess.com");
  } catch {
    return false;
  }
};
export const cloudflareReason = (url: string) =>
  `Cloudflare のログインが要る (${url})。remote-debugging 付きの Firefox ではログインが通らないため、` +
  "Firefox を通常起動に切り替える。開いているタブは閉じるが「以前のセッションを復元」で戻せる。" +
  "ログインできたら「ログインした」を選ぶと、ledger が BiDi 付きで起動し直して続ける";
