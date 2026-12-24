// Where the code is read from and where runtime data is written. They are the same checkout unless LEDGER_STATE_DIR is set.
import { isAbsolute, resolve } from "node:path";

export const STATE_DIR_ENV = "LEDGER_STATE_DIR";
/** Scripts, skills/, extensions/ and config/: serve only reads here. */
export const CODE_ROOT = resolve(import.meta.dir, "../../..");

/** review-factory.db, logs/ and review artifacts. Absolute only: children run in different directories, so a relative path would name different stores. */
export function stateRoot(env: Record<string, string | undefined> = process.env): string {
  const dir = env[STATE_DIR_ENV];
  if (!dir) return CODE_ROOT;
  if (!isAbsolute(dir)) throw new Error(`${STATE_DIR_ENV} must be an absolute path: ${dir}`);
  return resolve(dir);
}
export const STATE_ROOT = stateRoot();

/** What a child process needs in its environment to open the store under `state`. */
export const stateEnv = (state: string, code = CODE_ROOT): Record<string, string> => (state === code ? {} : { [STATE_DIR_ENV]: state });
