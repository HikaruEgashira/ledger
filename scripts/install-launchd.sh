#!/bin/sh
# Render launchd/*.plist.in with this checkout's path, this machine's tool paths and config/config.toml values
# into ~/Library/LaunchAgents and reload. Jobs listed in config disabled_jobs are unloaded and not rendered.
# Tool paths come from LEDGER_BUN / LEDGER_GH (or config gh_path) / LEDGER_CLAUDE, else `command -v` in the installing shell.
# LEDGER_STATE_DIR (absolute; default: this checkout) is where serve keeps review-factory.db and logs/ (docs/state-directory.md).
set -eu
repo_root=$(cd "$(dirname "$0")/.." && pwd)
dest="$HOME/Library/LaunchAgents"
state_dir=${LEDGER_STATE_DIR:-}
case "$state_dir" in ""|/*) ;; *) echo "install-launchd: LEDGER_STATE_DIR must be an absolute path: $state_dir" >&2; exit 1;; esac
state_root=${state_dir:-$repo_root}
# Without LEDGER_STATE_DIR the plist carries no such variable.
[ -n "$state_dir" ] && drop= || drop="/@STATE_DIR@/d"
mkdir -p "$dest" "$state_root/logs/review-poller"
need() { p=$(command -v "$1" 2>/dev/null) || { echo "install-launchd: $1 not found on PATH" >&2; exit 1; }; echo "$p"; }
bun=${LEDGER_BUN:-$(need bun)}
claude=${LEDGER_CLAUDE:-$(need claude)}
conf() { (cd "$repo_root/app" && "$bun" -e 'import { localConfig } from "./src/lib/org.ts"; const v = localConfig()[process.argv[1]]; console.log(Array.isArray(v) ? v.join("\n") : (v ?? ""))' "$1"); }
gh=${LEDGER_GH:-$(conf gh_path)}; [ -n "$gh" ] || gh=$(need gh)
prefix=$(conf launchd_label_prefix)
ghtkn_read_app=$(conf ghtkn_read_app)
disabled=$(conf disabled_jobs)
[ -n "$prefix" ] && [ -n "$ghtkn_read_app" ] || { echo "install-launchd: set launchd_label_prefix and ghtkn_read_app in config/config.toml" >&2; exit 1; }
path="$(dirname "$gh"):$(dirname "$bun"):$(dirname "$claude"):$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
# Syncs and pollers moved into serve (app/src/scheduler.ts): unload their old agents.
for job in review-decide-gh review-direct-sync review-mention-sync review-request-sync review-task-sync review-team-poller; do
  launchctl bootout "gui/$(id -u)/$prefix.$job" 2>/dev/null && echo "unloaded $prefix.$job (now run by serve)" || true
  rm -f "$dest/$prefix.$job.plist"
done
for tmpl in "$repo_root"/launchd/*.plist.in; do
  job=$(basename "$tmpl" .plist.in)
  label="$prefix.$job"
  out="$dest/$label.plist"
  launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
  i=0; while launchctl print "gui/$(id -u)/$label" >/dev/null 2>&1 && [ $i -lt 30 ]; do sleep 1; i=$((i+1)); done
  if printf '%s\n' "$disabled" | grep -qx "$job"; then
    rm -f "$out"
    echo "disabled $label"
    continue
  fi
  sed -e "$drop" -e "s#@STATE_DIR@#$state_dir#g" -e "s#@STATE_ROOT@#$state_root#g" -e "s#@REPO_ROOT@#$repo_root#g" -e "s#@HOME@#$HOME#g" -e "s#@LABEL_PREFIX@#$prefix#g" \
    -e "s#@GHTKN_READ_APP@#$ghtkn_read_app#g" \
    -e "s#@BUN@#$bun#g" -e "s#@GH@#$gh#g" -e "s#@PATH@#$path#g" "$tmpl" > "$out"
  plutil -lint "$out" >/dev/null
  launchctl bootstrap "gui/$(id -u)" "$out"
  echo "loaded $label -> $out"
done
