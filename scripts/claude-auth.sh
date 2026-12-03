#!/bin/sh
# Run claude (the rest of argv) with the long-lived token from `claude setup-token`, decrypted from the age-encrypted
# ~/.config/secrets/env.age (Secure Enclave key age-se.txt) right before launch. Only that one line reaches the child's
# environment; the plaintext is never written to a file, a log or argv.
# No token: do not fall back to the interactive login; hand the human's turn to GitHub and fail this run.
root=$(cd "$(dirname "$0")/.." && pwd)
dir=${LEDGER_SECRETS_DIR:-$HOME/.config/secrets}
token=$(age -d -i "$dir/age-se.txt" "$dir/env.age" 2>/dev/null | sed -n 's/^CLAUDE_CODE_OAUTH_TOKEN=//p' | tail -n 1)
if [ -z "$token" ]; then
  echo "error: CLAUDE_CODE_OAUTH_TOKEN missing in $dir/env.age; run: scripts/set-claude-token.sh" >&2
  bun "$root/app/src/claude-token.ts" missing >&2 || true
  exit 78
fi
CLAUDE_CODE_OAUTH_TOKEN=$token
export CLAUDE_CODE_OAUTH_TOKEN
unset token
exec "$@"
