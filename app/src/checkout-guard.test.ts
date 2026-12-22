import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { gitWrites, isDelegate, OVERRIDE, preToolUse, sharedCheckout } from "./checkout-guard";

const root = mkdtempSync(join(tmpdir(), "guard-"));
const main = join(root, "github.com/o/r");
const wt = join(root, "github.com/o/feat");
mkdirSync(join(main, ".git"), { recursive: true });
mkdirSync(wt, { recursive: true });
writeFileSync(join(wt, ".git"), "gitdir: x\n");
const env = { LEDGER_JOB: "1" };
const bash = (command: string, cwd = main) => ({ tool_name: "Bash", tool_input: { command }, cwd });

describe("gitWrites", () => {
  test("finds writes after cd and -C", () => {
    expect(gitWrites("cd /a && git checkout main", "/x")).toEqual([{ dir: "/a", sub: "checkout" }]);
    expect(gitWrites("git -C /b stash pop", "/x")).toEqual([{ dir: "/b", sub: "stash" }]);
  });
  test("ignores reads", () => {
    for (const c of ["git status", "git log --oneline", "git fetch", "git stash list", "git branch", "git tag", "git worktree add ../w b", "echo git commit"])
      expect(gitWrites(c, "/x")).toEqual([]);
  });
  test("leaves out a write whose directory the shell decides", () => {
    for (const c of ["cd $TMPDIR/pr && git reset --hard", 'git -C "$W" checkout x', "cd $(mktemp -d) && git commit -m x", "cd $W && cd sub && git add ."])
      expect(gitWrites(c, "/x")).toEqual([]);
    expect(gitWrites("cd $W && cd /a && git add .", "/x")).toEqual([{ dir: "/a", sub: "add" }]);
    expect(gitWrites("cd $HOME/r && git add .", "/x")).toEqual([{ dir: join(homedir(), "r"), sub: "add" }]);
  });
  test("skips heredoc bodies", () => expect(gitWrites("cat <<'EOF' > f\ngit commit -m x\nEOF\ngit status", "/x")).toEqual([]));
  test("branch move and reset are writes, delete is not", () => {
    for (const c of ["git branch -m a b", "git branch -f x HEAD~1", "git branch --move a b"]) expect(gitWrites(c, "/x")).toEqual([{ dir: "/x", sub: "branch" }]);
    for (const c of ["git branch -d x", "git branch -D x", "git branch --delete x"]) expect(gitWrites(c, "/x")).toEqual([]);
  });
});

describe("sharedCheckout", () => {
  test("main checkout under root", () => expect(sharedCheckout(join(main, "src"), root)).toBe(main));
  test("linked worktree is not shared", () => expect(sharedCheckout(wt, root)).toBeNull());
  test("outside root is not shared", () => expect(sharedCheckout(main, join(root, "other"))).toBeNull());
  test("a worker's own clone under respond-workspaces is not shared", () => {
    const own = join(main, "respond-workspaces/o/r-1");
    mkdirSync(join(own, ".git"), { recursive: true });
    expect(sharedCheckout(own, root)).toBeNull();
    expect(preToolUse(bash("git merge origin/main", own), env, root)).toBeNull();
    expect(preToolUse(bash("git merge origin/main"), env, root)?.sub).toBe("merge");
  });
});

describe("preToolUse", () => {
  test("denies a delegate's write in the main checkout", () => expect(preToolUse(bash("git checkout -b x"), env, root)?.sub).toBe("checkout"));
  test("passes a delegate's read", () => expect(preToolUse(bash("git status && git diff"), env, root)).toBeNull());
  test("passes writes in a worktree", () => expect(preToolUse(bash("git commit -m x", wt), env, root)).toBeNull());
  test("follows cd from a worktree into the main checkout", () => expect(preToolUse(bash(`cd ${main} && git stash`, wt), env, root)?.top).toBe(main));
  test("passes the person's own session", () => expect(preToolUse(bash("git commit -m x"), {}, root)).toBeNull());
  test("passes with the override in the environment", () => expect(preToolUse(bash("git commit -m x"), { ...env, [OVERRIDE]: "1" }, root)).toBeNull());
  test("ignores the override written in the command", () => expect(preToolUse(bash(`${OVERRIDE}=1 git commit -m x`), env, root)?.sub).toBe("commit"));
  test("subagent is a delegate", () => expect(isDelegate({ agent_id: "a" }, {})).toBe(true));
  test("session started in a linked worktree is a delegate", () => expect(isDelegate({}, { CLAUDE_PROJECT_DIR: wt })).toBe(true));
  test("session started in a main checkout is not", () => expect(isDelegate({}, { CLAUDE_PROJECT_DIR: main })).toBe(false));
});
