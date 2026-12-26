import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { skillRef, stateNote } from "./extensions.ts";

test("skillRef names the host extension only when it exists", () => {
  const root = mkdtempSync(join(tmpdir(), "ext-"));
  expect(skillRef("skills/a/SKILL.md", root)).toBe(`${root}/skills/a/SKILL.md${stateNote()}`);
  mkdirSync(join(root, "extensions/skills/a"), { recursive: true });
  writeFileSync(join(root, "extensions/skills/a/SKILL.md"), "x");
  expect(skillRef("skills/a/SKILL.md", root)).toBe(`${root}/skills/a/SKILL.md (then ${root}/extensions/skills/a/SKILL.md, this host's extension of it)${stateNote()}`);
});
