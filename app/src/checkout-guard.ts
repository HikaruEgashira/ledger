// Two workers sharing one checkout under ~/ghq switched its branch under each other, left it on a detached HEAD and
// popped each other's stash. A delegate works in its own clone; the main
// checkout under ~/ghq stays the person's. This Claude Code PreToolUse hook denies a delegate's git write in a main
// checkout. Reads (status, log, diff, fetch) pass, and so does anything run from the delegate's own copy.
import { appendFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

/** Subcommands that change the working tree, the index, HEAD or the stash of the checkout they run in. */
const WRITES = new Set([
  "checkout", "switch", "stash", "commit", "reset", "merge", "rebase", "pull", "cherry-pick", "revert", "restore",
  "add", "rm", "mv", "am", "apply", "clean", "bisect", "tag",
]);
// `branch` writes with a flag that moves, copies or resets one. Deleting passes: git refuses it for a branch any worktree
// has checked out, and a worker removing its own finished branch has no worktree left to run it from.
const BRANCH_WRITE = /^-(m|M|f|c|C)$|^--(move|force|copy)$/;

/** Opt-out set by the person in the environment the session starts with. Not read from the command: a delegate denied
 * once would add it to its own command and go on (seen while verifying #1413). */
export const OVERRIDE = "LEDGER_SHARED_CHECKOUT_OK";

/** The top of the git checkout holding `dir`, and whether it is a main checkout (.git is a directory). */
export function checkoutOf(dir: string): { top: string; main: boolean } | null {
  for (let d = resolve(dir); ; d = dirname(d)) {
    const git = join(d, ".git");
    if (existsSync(git)) return { top: d, main: statSync(git).isDirectory() };
    if (dirname(d) === d) return null;
  }
}

/** Whether `dir` lies in a main checkout under the shared root (~/ghq by default). A clone under
 * `respond-workspaces/` belongs to one worker (skills/respond-authored-prs), so it is not shared. */
export const sharedCheckout = (dir: string, root = join(homedir(), "ghq")): string | null => {
  const c = checkoutOf(dir);
  return c && c.main && (c.top + "/").startsWith(resolve(root) + "/") && !c.top.includes("/respond-workspaces/") ? c.top : null;
};

const words = (s: string): string[] => (s.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((w) => w.replace(/^["']|["']$/g, ""));
/** The directory a path names, or null when the shell decides it (an unknown variable, a substitution). */
const expand = (p: string, cwd: string | null): string | null => {
  const s = p.replace(/^~(?=\/|$)/, homedir()).replace(/^\$(?:HOME|\{HOME\})(?=\/|$)/, homedir());
  if (/[$`]/.test(s)) return null;
  return isAbsolute(s) ? resolve(s) : cwd === null ? null : resolve(cwd, s);
};

/** The git writes in a shell command, each with the directory it runs in (following `cd` and `git -C`). A write whose
 * directory cannot be known from the text is left out: guessing denied work in temporary clones. */
export function gitWrites(command: string, cwd: string): { dir: string; sub: string }[] {
  const out: { dir: string; sub: string }[] = [];
  let here: string | null = cwd;
  // A heredoc body is data (a script, a commit message), not commands run here.
  const body = command.replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2(?=\n|$)/g, "");
  for (const part of body.split(/&&|\|\||;|\||\n/)) {
    const w = words(part.trim());
    while (w.length && /^[A-Z_][A-Z0-9_]*=/.test(w[0])) w.shift();
    if (w[0] === "cd" && w[1]) {
      here = expand(w[1], here);
      continue;
    }
    const g = w.indexOf("git");
    if (g < 0 || (g > 0 && !["command", "exec", "env", "time", "nice", "sudo"].includes(w[g - 1]))) continue;
    let dir: string | null = here;
    let i = g + 1;
    for (; i < w.length && w[i].startsWith("-"); i++) {
      if (w[i] === "-C" && w[i + 1]) dir = expand(w[++i], dir);
      else if (w[i] === "-c" || w[i] === "--git-dir" || w[i] === "--work-tree") i++;
    }
    const sub = w[i];
    if (!sub) continue;
    if (WRITES.has(sub) || (sub === "branch" && w.slice(i + 1).some((a) => BRANCH_WRITE.test(a)))) {
      // `git stash list|show` and `git tag` with no name only read.
      if (sub === "stash" && ["list", "show"].includes(w[i + 1])) continue;
      if (sub === "tag" && (w.length === i + 1 || ["-l", "--list"].includes(w[i + 1]))) continue;
      if (dir !== null) out.push({ dir, sub });
    }
  }
  return out;
}

/** Who must not write to a shared checkout: a ledger job, a subagent, or a session started in a linked worktree. */
export function isDelegate(input: { agent_id?: string }, env: Record<string, string | undefined>): boolean {
  if (env.LEDGER_JOB) return true;
  if (input.agent_id) return true;
  const start = env.CLAUDE_PROJECT_DIR;
  if (start && isAbsolute(start)) {
    const c = checkoutOf(start);
    if (c && !c.main) return true;
    if ((resolve(start) + "/").startsWith(join(homedir(), ".t3/worktrees") + "/")) return true;
  }
  return false;
}

export type HookInput = { tool_name?: string; tool_input?: { command?: string }; cwd?: string; agent_id?: string; session_id?: string };

export function preToolUse(input: HookInput, env: Record<string, string | undefined> = process.env, root?: string): { top: string; sub: string; reason: string } | null {
  if (input.tool_name !== "Bash") return null;
  const command = input.tool_input?.command ?? "";
  if (!command || env[OVERRIDE] === "1") return null;
  if (!isDelegate(input, env)) return null;
  for (const { dir, sub } of gitWrites(command, input.cwd ?? process.cwd())) {
    const top = sharedCheckout(dir, root);
    if (!top) continue;
    return {
      top,
      sub,
      reason:
        `共有の checkout ${top} での \`git ${sub}\` を止めた。ほかの担当と同じ checkout を使うと、branch や stash を互いに書き換えてしまう。担当専用の clone なら続けられる: ` +
        `\`git clone --reference ${top} --dissociate "$(git -C ${top} remote get-url origin)" "$(mktemp -d)/repo"\` の後、そこに cd して続ける。` +
        `読み取り (status, log, diff, fetch) は共有の checkout でも通る。`,
    };
  }
  return null;
}

if (import.meta.main) {
  let input: HookInput = {};
  try {
    input = JSON.parse((await Bun.stdin.text()) || "{}");
  } catch {}
  const hit = preToolUse(input);
  if (hit) {
    // Metric: denied writes to a shared checkout, per day.
    try {
      const { append } = await import("./lib/store.ts");
      const { STATE_ROOT } = await import("./lib/paths.ts");
      append(join(STATE_ROOT, "shared_checkout"), { event: "SHARED_CHECKOUT_DENIED", top: hit.top, sub: hit.sub, session: input.session_id, cwd: input.cwd, at: new Date().toISOString() });
    } catch {}
    console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: hit.reason } }));
  }
  process.exit(0);
}
