// Host extensions: extensions/ (gitignored) adds org-specific skill text and connectors on top of the published core.
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

export const ROOT = resolve(import.meta.dir, "../../..");
export const EXT_DIR = join(ROOT, "extensions");

/** extensions/<same relative path> overlays a core skill file when present. */
export function extensionOf(path: string, root = ROOT): string | undefined {
  const ext = join("extensions", path);
  return existsSync(join(root, ext)) ? ext : undefined;
}

/** Prompt phrase naming a core skill and its host extension, if any; absolute, since runners look up a relative skill path in their own skill directories. */
export function skillRef(path: string, root = ROOT): string {
  const ext = extensionOf(path, root);
  return ext ? `${join(root, path)} (then ${join(root, ext)}, this host's extension of it)` : join(root, path);
}

/** Connector roots: core skills/sources, then extensions/skills/sources. */
export const sourceDirs = (root = ROOT): string[] => [join(root, "skills/sources"), join(root, "extensions/skills/sources")];

