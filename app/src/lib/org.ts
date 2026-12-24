import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CODE_ROOT } from "./paths.ts";

export const CONFIG_TOML = join(CODE_ROOT, "config/config.toml");

// Machine / organization specific settings (config/config.toml, gitignored).
export function localConfig(path = CONFIG_TOML): Record<string, any> {
  return existsSync(path) ? Bun.TOML.parse(readFileSync(path, "utf8")) as Record<string, any> : {};
}

let cached: string | undefined;

// GitHub org this agent is restricted to: $REVIEW_ORG, else org in config.toml.
export function configuredOrg(): string | undefined {
  const value = process.env.REVIEW_ORG || localConfig().org;
  return typeof value === "string" && /^[A-Za-z0-9-]+$/.test(value) ? value : undefined;
}

export function org(): string {
  if (cached) return cached;
  const value = configuredOrg();
  if (!value)
    throw new Error(`GitHub org is not configured: set REVIEW_ORG or org in ${CONFIG_TOML}`);
  return (cached = value);
}

/** ghtkn app for GitHub writes: ghtkn_write_app, else <org>/write. */
export const writeApp = (cfg: Record<string, any>, owner = cfg.org): string | undefined =>
  typeof cfg.ghtkn_write_app === "string" && cfg.ghtkn_write_app ? cfg.ghtkn_write_app : owner ? `${owner}/write` : undefined;

export const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
