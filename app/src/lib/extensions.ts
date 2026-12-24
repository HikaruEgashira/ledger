// Host extensions: extensions/ (gitignored) adds org-specific skill text and connectors on top of the published core.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { CODE_ROOT, STATE_ROOT } from "./paths.ts";

export const ROOT = CODE_ROOT;
export const EXT_DIR = join(ROOT, "extensions");

/** extensions/<same relative path> overlays a core skill file when present. */
export function extensionOf(path: string, root = ROOT): string | undefined {
  const ext = join("extensions", path);
  return existsSync(join(root, ext)) ? ext : undefined;
}

/** Tells a worker where the runtime paths a skill names are; empty while they are in the checkout it starts in. */
export const stateNote = (state = STATE_ROOT, code = CODE_ROOT): string => state === code ? ""
  : ` (resolve its relative runtime paths, i.e. logs/, review-artifacts/, delivery-artifacts/, repositories/ and respond-workspaces/, under ${state}; run its commands from ${code} and write nothing there)`;

/** Prompt phrase naming a core skill and its host extension, if any; absolute, since runners look up a relative skill path in their own skill directories. */
export function skillRef(path: string, root = ROOT): string {
  const ext = extensionOf(path, root);
  return (ext ? `${join(root, path)} (then ${join(root, ext)}, this host's extension of it)` : join(root, path)) + stateNote();
}

/** Connector roots: core skills/sources, then extensions/skills/sources. */
export const sourceDirs = (root = ROOT): string[] => [join(root, "skills/sources"), join(root, "extensions/skills/sources")];

