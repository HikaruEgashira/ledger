import { describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { askedByName, context, liveEvidence, SETTLED } from "./judge-context.ts";
import { EVIDENCE_SCRIPT, persist } from "./queue.ts";

const pr = {
  author: { login: "alice" }, title: "t", state: "OPEN", isDraft: false, reviewDecision: "REVIEW_REQUIRED", body: "x".repeat(5000),
  reviewRequests: { nodes: [{ requestedReviewer: { login: "me" } }, { requestedReviewer: { slug: "core" } }, { requestedReviewer: null }] },
  latestReviews: { nodes: [] }, files: { totalCount: 1, nodes: [{ path: "a.ts" }] },
};

describe("judge evidence", () => {
  it("names requested people and teams, the first CODEOWNERS, and a truncated body", () => {
    const out = liveEvidence({ viewer: { login: "me" }, repository: { github: null, root: { text: "* @alice" }, docs: { text: "* @bob" }, pullRequest: pr } })!;
    expect(out).toContain('"reviewRequests":["me","team:core","unknown"]');
    expect(out).toContain("* @alice");
    expect(out).not.toContain("@bob");
    expect(out).toContain("[truncated: 1000 more characters]");
  });
  it("tells the run to read the PR itself when GitHub did not answer", () => {
    expect(liveEvidence({ repository: null })).toBeNull();
    expect(context({ status: "candidate" }, null, "RULES")).toContain("unavailable: read it with gh");
  });
  it("appends the evidence to the prompt only and keeps the runner's exit code", () => {
    const dir = mkdtempSync(join(tmpdir(), "judge-"));
    const bun = join(dir, "bun"), exit = join(dir, "exit");
    writeFileSync(bun, "#!/bin/sh\nprintf '%s' ' EVIDENCE \"q\" $x'\n", { mode: 0o755 });
    const r = Bun.spawnSync(["/bin/sh", "-c", 'run() { "$@"; }; ' + EVIDENCE_SCRIPT, "sh", "/bin/sh", "-c", 'printf "%s|" "$@"; exit 3', "r", "a b", "prompt"], {
      env: { ...process.env, QUEUE_BUN: bun, QUEUE_EVIDENCE: "j", QUEUE_URL: "u", QUEUE_EXIT_FILE: exit },
    });
    expect(r.stdout.toString()).toBe('a b|prompt EVIDENCE "q" $x|');
    expect(readFileSync(exit, "utf8")).toBe("3\n");
  });
});

describe("askedByName", () => {
  const data = (requestedReviewer: object | null, state = "OPEN") => ({ viewer: { login: "Me" }, repository: { pullRequest: { state, reviewRequests: { nodes: [{ requestedReviewer }] } } } });
  it("settles only an open PR that requests me by login", () => {
    expect(askedByName(data({ __typename: "User", login: "me" }))).toBe("me");
    expect(askedByName(data({ __typename: "User", login: "alice" }))).toBeNull();
    expect(askedByName(data({ __typename: "Team", slug: "me" }))).toBeNull();
    expect(askedByName(data(null))).toBeNull();
    expect(askedByName(data({ __typename: "User", login: "me" }, "MERGED"))).toBeNull();
    expect(askedByName(null)).toBeNull();
  });
  it("ends the job cleanly without starting the agent", () => {
    const dir = mkdtempSync(join(tmpdir(), "judge-"));
    const bun = join(dir, "bun"), exit = join(dir, "exit");
    writeFileSync(bun, `#!/bin/sh\nexit ${SETTLED}\n`, { mode: 0o755 });
    const r = Bun.spawnSync(["/bin/sh", "-c", 'run() { "$@"; }; ' + EVIDENCE_SCRIPT, "sh", "/bin/sh", "-c", "echo started"], {
      env: { ...process.env, QUEUE_BUN: bun, QUEUE_EVIDENCE: "j", QUEUE_URL: "u", QUEUE_EXIT_FILE: exit },
    });
    expect(r.exitCode).toBe(0);
    expect(r.stdout.toString()).toBe("");
    expect(readFileSync(exit, "utf8")).toBe("0\n");
  });
});

describe("persist", () => {
  it("retries a locked database and passes other errors through", () => {
    let n = 0;
    persist(() => {
      if (++n < 3) throw new Error("database is locked");
    });
    expect(n).toBe(3);
    expect(() => persist(() => { n++; throw new Error("disk full"); })).toThrow("disk full");
    expect(n).toBe(4);
  });
});
