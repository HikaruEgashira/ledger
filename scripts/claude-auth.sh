#!/bin/sh
# Run claude (the rest of argv) with the long-lived token from `claude setup-token`, read from the macOS Keychain right
# before launch. The value lives only in this process's environment: never in plist, config, logs or argv.
# No token: do not fall back to the interactive login; hand the human's turn to GitHub and fail this run.
root=$(cd "$(dirname "$0")/.." && pwd)
service=${LEDGER_CLAUDE_KEYCHAIN_SERVICE:-ledger-claude-oauth}
token=$(security find-generic-password -s "$service" -w 2>/dev/null)
if [ -z "$token" ]; then
  echo "error: claude token missing in Keychain ($service); run: claude setup-token" >&2
  bun "$root/app/src/claude-token.ts" missing >&2 || true
  exit 78
fi
CLAUDE_CODE_OAUTH_TOKEN=$token
export CLAUDE_CODE_OAUTH_TOKEN
unset token
exec "$@"
