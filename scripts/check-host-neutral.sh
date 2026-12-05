#!/usr/bin/env bash
# ledger stays host-neutral and auth-neutral:
#   1. no tracked file names a specific host deployment;
#   2. core and app carry no OAuth/token handling. The agent runner (worker_command) owns credentials (docs/agent-runner.md);
#   3. no tracked symlinks.
# Exceptions go in scripts/host-neutral-allow.txt, one `path:regex` per line matched against `git grep -n` output;
# each entry needs a comment saying why. The patterns are split so this script does not match itself.
set -euo pipefail
cd "$(dirname "$0")/.."
allow="scripts/host-neutral-allow.txt"
filter() {
  if [ -s "$allow" ]; then grep -vE -f <(grep -vE '^\s*(#|$)' "$allow" | sed -E 's/^([^:]+):(.*)$/^\1:[0-9]+:.*\2/') || true; else cat; fi
}
fail=0

hosts="gh""-intel|hika""evi"
hits=$(git grep -nIiE "$hosts" | filter || true)
if [ -n "$hits" ]; then
  echo "$hits"
  echo "host-specific names found above; use host-neutral wording (a host, example-org/repo) or config" >&2
  fail=1
fi

auth="o""auth|refresh_?""token|access_?""token|id_""token|client_""secret|api_?""key|key""chain|setup-""token|claude ""login|ANTHROPIC_""(API|AUTH)|CLAUDE_CODE_""OAUTH"
hits=$(git grep -nIiE "$auth" -- packages/core app ':!app/bun.lock' | filter || true)
if [ -n "$hits" ]; then
  echo "$hits"
  echo "credential-specific identifiers found above in core/app; credentials belong to the agent runner (docs/agent-runner.md)" >&2
  fail=1
fi
# 3. no tracked symlink: a link to an absolute path only resolves on the machine that made it (an app/dist link to
#    itself once broke every build with ELOOP).
links=$(git ls-files -s | awk '$1 == "120000" {print $4}')
if [ -n "$links" ]; then
  echo "$links"
  echo "tracked symlinks found above; commit the file itself or create the link at setup time" >&2
  fail=1
fi
exit $fail
