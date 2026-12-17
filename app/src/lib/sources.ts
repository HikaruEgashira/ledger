// Work-tool connectors: each skills/sources/<name>/SOURCE.md (or extensions/skills/sources/<name>/SOURCE.md) declares how its URLs map to task ids; the body tells workers how to use its MCP server.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sourceDirs } from "./extensions.ts";
import { cardRef, sourceKey as keyOf, type SourceRule } from "../../webui/sourcekey.ts";

export { cardRef };
export interface SourceDef extends SourceRule {
  description: string;
  /** MCP server whose tools reach the tool. */
  mcp: string;
  /** SOURCE.md path, for worker prompts. */
  path: string;
}

const DIRS = sourceDirs();

export function parseSource(text: string, path = ""): SourceDef {
  const m = /^---\n([\s\S]*?)\n---/.exec(text);
  if (!m) throw new Error(`missing front matter: ${path}`);
  const d = Bun.YAML.parse(m[1]!) as Partial<SourceDef>;
  if (!d.name || !/^[a-z][a-z0-9-]*$/.test(d.name)) throw new Error(`invalid source name: ${path}`);
  if (!d.mcp || !d.hosts?.length || !d.urls?.length) throw new Error(`source ${d.name} needs mcp, hosts and urls`);
  for (const u of d.urls) new RegExp(u.match);
  return { description: "", ...d, path } as SourceDef;
}

let cache: SourceDef[] | null = null;
const loadDir = (dir: string): SourceDef[] => existsSync(dir)
  ? readdirSync(dir).filter((n) => existsSync(join(dir, n, "SOURCE.md"))).sort().map((n) => parseSource(readFileSync(join(dir, n, "SOURCE.md"), "utf8"), join(dir, n, "SOURCE.md")))
  : [];

/** Core connectors plus host extensions; an extension connector replaces a core one of the same name. */
export function loadSources(dir?: string): SourceDef[] {
  if (dir) return loadDir(dir);
  if (cache) return cache;
  const byName = new Map<string, SourceDef>();
  for (const d of DIRS) for (const s of loadDir(d)) byName.set(s.name, s);
  return (cache = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)));
}

/** Url rules only: what the browser needs to key and label links. */
export const sourceRules = (): SourceRule[] => loadSources().map(({ name, hosts, urls, id, record }) => ({ name, hosts, urls, id, record }));

export const sourceKey = (url: string, sources: SourceRule[] = loadSources()) => keyOf(url, sources);
export const sourceOf = (id: string, sources: SourceDef[] = loadSources()) => sources.find((s) => id.startsWith(s.name + ":"));
