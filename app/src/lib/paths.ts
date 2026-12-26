// Where the code is read from and where runtime data is written. They are the same checkout unless LEDGER_STATE_DIR is set
// or scripts/install-launchd.sh recorded that this checkout's data moved.
//   bun app/src/lib/paths.ts    prints the state directory, for shell scripts and sqlite3
import { readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

export const STATE_DIR_ENV = "LEDGER_STATE_DIR";
/** Untracked file in a checkout's root: the state directory of the serve installed from it. Only the installer writes it. */
export const STATE_DIR_RECORD = ".ledger-state-dir";
/** Scripts, skills/, extensions/ and config/: serve only reads here. */
export const CODE_ROOT = resolve(import.meta.dir, "../../..");

function absolute(dir: string, source: string): string {
  if (!isAbsolute(dir)) throw new Error(`${source} must be an absolute path: ${dir}`);
  return resolve(dir);
}

function recorded(code: string): string | undefined {
  const file = join(code, STATE_DIR_RECORD);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    // Falling back to the checkout here would write to the old store without a word.
    throw e;
  }
  return absolute(text.replace(/\n$/, ""), file);
}

/**
 * review-factory.db, logs/ and review artifacts: the variable, else the installer's record, else the checkout.
 * An empty variable is the checkout itself, whatever the record says.
 * Absolute only: children run in different directories, so a relative path would name different stores.
 */
export function stateRoot(env: Record<string, string | undefined> = process.env, code = CODE_ROOT): string {
  const dir = env[STATE_DIR_ENV];
  if (dir === undefined) return recorded(code) ?? code;
  return dir === "" ? code : absolute(dir, STATE_DIR_ENV);
}
export const STATE_ROOT = stateRoot();

/** What a child process needs in its environment to open the store under `state`. Never nothing: the child would follow a record its parent did not. */
export const stateEnv = (state: string, code = CODE_ROOT): Record<string, string> => ({ [STATE_DIR_ENV]: state === code ? "" : state });

if (import.meta.main) console.log(STATE_ROOT);
