import { afterEach, expect, it } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localConfig, writeApp } from "../lib/org.ts";
import { ghWrite } from "./core.ts";

const KEYS = ["REVIEWCTL_GH", "GHTKN_APP", "REVIEW_ORG"] as const;
const saved = KEYS.map((k) => [k, process.env[k]] as const);
let dir: string | undefined;
afterEach(() => {
  for (const [k, v] of saved) v === undefined ? delete process.env[k] : (process.env[k] = v);
  if (dir) rmSync(dir, { recursive: true, force: true });
});

it.each(["", "acme/read"])("writes with the configured write app when the shell has GHTKN_APP=%p", (shellApp) => {
  dir = mkdtempSync(join(tmpdir(), "write-app-gh-"));
  const gh = join(dir, "gh");
  writeFileSync(gh, '#!/bin/sh\nprintf %s "$GHTKN_APP"\n');
  chmodSync(gh, 0o755);
  Object.assign(process.env, { REVIEWCTL_GH: gh, GHTKN_APP: shellApp, REVIEW_ORG: "acme" });

  expect(ghWrite(["api"], "{}").stdout).toBe(writeApp(localConfig(), "acme")!);
});
