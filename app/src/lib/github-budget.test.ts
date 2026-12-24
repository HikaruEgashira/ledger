import { describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { budget, githubBudget, refreshLimits } from "./github-budget.ts";

const b = (remaining: number, reset = 100) => ({ remaining, limit: 5000, reset });

describe("budget", () => {
  it("caches unavailable limits and retries after the TTL", () => {
    const gh = join(mkdtempSync(join(tmpdir(), "budget-")), "gh");
    const read = (now: number) => githubBudget(0, now, { gh_path: gh });
    expect(read(0)).toEqual({ starts: 0, reason: "GitHub rate limit unavailable" });
    writeFileSync(gh, `#!/bin/sh\necho '${JSON.stringify({ core: b(1010), graphql: b(5000) })}'\n`, { mode: 0o755 });
    expect(read(1)).toEqual({ starts: 0, reason: "GitHub rate limit unavailable" });
    expect(read(60_000).starts).toBe(0);
    writeFileSync(gh, `#!/bin/sh\necho '{"core":null,"graphql":null}'\n`);
    expect(read(120_000)).toEqual({ starts: 0, reason: "GitHub rate limit unavailable" });
  });
  it("refreshes without blocking timers and serves the next budget from the cache", async () => {
    const gh = join(mkdtempSync(join(tmpdir(), "budget-")), "gh");
    writeFileSync(gh, `#!/bin/sh\nsleep 0.3\necho '${JSON.stringify({ core: b(4000), graphql: b(5000) })}'\n`, { mode: 0o755 });
    let ticks = 0;
    const timer = setInterval(() => ticks++, 20);
    await refreshLimits(gh);
    clearInterval(timer);
    expect(ticks).toBeGreaterThan(3);
    writeFileSync(gh, "#!/bin/sh\nexit 1\n");
    expect(githubBudget(0, Date.now(), { gh_path: gh, github_reserve: 1000 })).toEqual({ starts: 50 });
  });
  it("admits workers that fit above the reserve", () => expect(budget({ core: b(4000), graphql: b(5000) }, 1000, 60)).toEqual({ starts: 50 }));
  it("counts what running workers will still spend", () => expect(budget({ core: b(4000), graphql: b(5000) }, 1000, 60, 45).starts).toBe(5));
  it("follows the tighter bucket", () => expect(budget({ core: b(5000), graphql: b(1600) }, 1000, 60).starts).toBe(10));
  it("blocks until the reset when only the reserve is left", () =>
    expect(budget({ core: b(1030, 1234), graphql: b(5000) }, 1000, 60)).toEqual({ starts: 0, reason: "core 1030/5000 (reserve 1000)", until: 1234000 }));
});
