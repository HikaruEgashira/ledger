// Read-only AWS profiles task workers may use, keyed by account ID (config.toml [aws_profiles]).
import { localConfig } from "./lib/org.ts";

const ACCOUNT = /^\d{12}$/;
const READ_ONLY = /read-?only/i;
const INHERITED = /^AWS_(ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN|PROFILE|DEFAULT_PROFILE|ROLE_ARN|WEB_IDENTITY_TOKEN_FILE|CONTAINER_)/;

/** Account ID → profile. Entries whose profile name does not say read-only are dropped: a task worker never gets write access. */
export function awsProfiles(c: Record<string, any> = localConfig()): Record<string, string> {
  const t = c.aws_profiles;
  if (!t || typeof t !== "object") return {};
  const out: Record<string, string> = {};
  for (const [account, profile] of Object.entries(t)) if (ACCOUNT.test(account) && typeof profile === "string" && READ_ONLY.test(profile)) out[account] = profile;
  return out;
}

/** Task worker env: no credentials inherited from the daemon, only the map of read-only profiles. */
export function taskWorkerEnv(env: Record<string, string | undefined>, profiles = awsProfiles()): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) if (!INHERITED.test(k)) out[k] = v;
  if (Object.keys(profiles).length) out.LEDGER_AWS_PROFILES = JSON.stringify(profiles);
  return out;
}

// `bun app/src/aws-profiles.ts <account>` prints that account's profile; exit 1 when none is configured.
if (import.meta.main) {
  const account = process.argv[2] ?? "";
  const map = process.env.LEDGER_AWS_PROFILES ? JSON.parse(process.env.LEDGER_AWS_PROFILES) as Record<string, string> : awsProfiles();
  if (!account) console.log(JSON.stringify(map));
  else if (map[account]) console.log(map[account]);
  else { console.error(`no read-only profile for ${account}`); process.exit(1); }
}
