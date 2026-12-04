#!/usr/bin/env bash
# ledger stays host-neutral: no tracked file names a specific remote host deployment.
# The names are split so this script does not match itself.
set -euo pipefail
cd "$(dirname "$0")/.."
pattern="gh""-intel|hika""evi"
if git grep -nIiE "$pattern"; then
  echo "host-specific names found above; use host-neutral wording (a remote host, example-org/repo) or config" >&2
  exit 1
fi
