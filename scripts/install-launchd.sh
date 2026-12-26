#!/bin/sh
# Build this checkout, copy what serve needs into a root-owned directory, and point launchd at the copy, so nothing
# running as the user can rewrite the code launchd starts. Rerun it to update the code (docs/state-directory.md).
#   LEDGER_INSTALL_DIR  the copy (default /opt/ledger). Its parent must already be root-owned.
#   LEDGER_STATE_DIR    review-factory.db and logs/ (absolute; default: the installed plist's, else ~/.local/state/ledger/data).
#                       A store the previous plist (or, without one, this checkout) used is copied there, never removed.
#                       The result is recorded in this checkout's .ledger-state-dir, which code started from the checkout
#                       without LEDGER_STATE_DIR follows (app/src/lib/paths.ts). It also stands in for a missing plist.
# Tool paths come from LEDGER_BUN / LEDGER_GH (or config gh_path) / LEDGER_CLAUDE, else `command -v` in the installing shell.
# Jobs listed in config disabled_jobs are unloaded and not rendered. sudo is used only for the copy.
set -eu
die() { echo "install-launchd: $*" >&2; exit 1; }
[ "$(id -u)" -ne 0 ] || die "run as the user who owns the LaunchAgent, not as root"
repo_root=$(cd "$(dirname "$0")/.." && pwd)
dest="$HOME/Library/LaunchAgents"
domain="gui/$(id -u)"
need() { p=$(command -v "$1" 2>/dev/null) || die "$1 not found on PATH"; echo "$p"; }
bun=${LEDGER_BUN:-$(need bun)}
claude=${LEDGER_CLAUDE:-$(need claude)}
conf() { (cd "$repo_root/app" && "$bun" -e 'import { localConfig } from "./src/lib/org.ts"; const v = localConfig()[process.argv[1]]; console.log(Array.isArray(v) ? v.join("\n") : (v ?? ""))' "$1"); }
gh=${LEDGER_GH:-$(conf gh_path)}; [ -n "$gh" ] || gh=$(need gh)
prefix=$(conf launchd_label_prefix)
ghtkn_read_app=$(conf ghtkn_read_app)
disabled=$(conf disabled_jobs)
[ -n "$prefix" ] && [ -n "$ghtkn_read_app" ] || die "set launchd_label_prefix and ghtkn_read_app in config/config.toml"

# --- where the copy goes ---
install_dir=${LEDGER_INSTALL_DIR:-/opt/ledger}
case "$install_dir" in /*) ;; *) die "LEDGER_INSTALL_DIR must be an absolute path: $install_dir";; esac
name=$(basename "$install_dir")
case "$name" in /|.|..) die "LEDGER_INSTALL_DIR must name a directory: $install_dir";; esac
parent=$(cd "$(dirname "$install_dir")" 2>/dev/null && pwd -P) || die "$(dirname "$install_dir") does not exist"
[ "$parent" != / ] || die "LEDGER_INSTALL_DIR must not be directly under /"
install_root="$parent/$name"
staging="$install_root.staging"
previous="$install_root.previous"
# Whoever can write a parent directory can swap the copy under it, whatever the copy's own owner is.
p=$parent
while :; do
  bad=$(sudo find "$p" -prune \( ! -user 0 -o -perm -020 -o -perm -002 \) -print)
  [ -z "$bad" ] || die "$p must be owned by root and not writable by group or others; choose another LEDGER_INSTALL_DIR"
  [ "$p" != / ] || break
  p=$(dirname "$p")
done
if [ -L "$install_root" ] || { [ -e "$install_root" ] && [ ! -f "$install_root/app/src/server.ts" ]; }; then
  die "$install_root exists and is not an installed ledger"
fi

# --- where the data goes, and where it is now ---
serve_plist="$dest/$prefix.reviewctl-serve.plist"
state_record="$repo_root/.ledger-state-dir"
from=$repo_root
installed_state=
if [ -f "$serve_plist" ]; then
  installed_state=$(sed -n 's#.*<key>LEDGER_STATE_DIR</key><string>\(.*\)</string>.*#\1#p' "$serve_plist")
  from=$(sed -n 's#.*<string>\(.*\)/logs/reviewctl-serve\.log</string>.*#\1#p' "$serve_plist")
  [ -n "$from" ] || from=$repo_root
elif [ -f "$state_record" ]; then
  installed_state=$(cat "$state_record")
  from=$installed_state
fi
state_dir=${LEDGER_STATE_DIR:-${installed_state:-$HOME/.local/state/ledger/data}}
case "$state_dir" in /*) ;; *) die "LEDGER_STATE_DIR must be an absolute path: $state_dir";; esac
case "$state_dir/" in "$install_root"/*) die "LEDGER_STATE_DIR must be outside $install_root";; esac
db=review-factory.db
store_copy="$repo_root/app/src/lib/store-copy.ts"
migrate=
if [ "$from" != "$state_dir" ] && [ -f "$from/$db" ]; then
  if [ ! -e "$state_dir/$db" ]; then
    migrate=1
    "$bun" "$store_copy" check "$from/$db"
  elif [ -f "$serve_plist" ]; then
    die "serve uses $from/$db but $state_dir/$db also exists; move the one you do not want aside"
  fi
fi

# --- bun: the real binary, because a profile symlink can be repointed by the user ---
user_writable() {
  q=$1
  while :; do
    if [ -w "$q" ] || [ -O "$q" ]; then return 0; fi
    [ "$q" != / ] || return 1
    q=$(dirname "$q")
  done
}
bun_real=$("$bun" -e 'console.log(require("node:fs").realpathSync(process.execPath))')
[ -x "$bun_real" ] || die "cannot resolve the bun binary behind $bun"
copy_bun=
run_bun=$bun_real
case "$bun_real" in "$install_root"/*) copy_bun=1;; esac
if user_writable "$bun_real"; then copy_bun=1; fi
[ -z "$copy_bun" ] || run_bun="$install_root/bin/bun"

# --- undo everything below when a step fails ---
# Without a template, macOS mktemp ignores TMPDIR.
work=$(mktemp -d "${TMPDIR:-/tmp}/install-launchd.XXXXXX")
mkdir "$work/new" "$work/old" "$work/removed"
staged='' swapping='' stopped='' migrating='' recording=''
discard_copy() { sudo rm -rf "${parent:?}/${name:?}.${1:?}"; }
unlink_plist() { [ ! -f "$dest/$1" ] || mv -f "$dest/$1" "$work/removed/"; }
stop() {
  launchctl bootout "$domain/$1" 2>/dev/null || true
  i=0; while launchctl print "$domain/$1" >/dev/null 2>&1; do
    [ $i -lt 30 ] || return 1
    sleep 1; i=$((i+1))
  done
}
finish() {
  rc=$?
  trap - EXIT INT TERM HUP
  set +e
  if [ $rc -ne 0 ]; then
    if [ -n "$stopped" ]; then
      for f in "$work"/new/*.plist; do stop "$(basename "$f" .plist)"; unlink_plist "$(basename "$f")"; done
    fi
    if [ -n "$swapping" ] && [ ! -d "$staging" ]; then sudo mv "$install_root" "$staging"; fi
    if [ -n "$swapping" ] && [ -d "$previous" ]; then sudo mv "$previous" "$install_root"; fi
    # Before the store it names is moved away, or a CLI would create an empty one there.
    if [ -n "$recording" ]; then
      if [ -f "$work/state-record" ]; then cp -p "$work/state-record" "$state_record.new" && mv -f "$state_record.new" "$state_record"
      else rm -f "$state_record" "$state_record.new"; fi
    fi
    # The copy this run made: the original is intact, and a stale copy would block the next run.
    if [ -n "$migrating" ]; then
      for s in "" -wal -shm; do [ ! -f "$state_dir/$db$s" ] || mv -f "$state_dir/$db$s" "$state_dir/$db.failed-install$s"; done
    fi
    if [ -n "$stopped" ]; then
      for f in "$work"/old/*.plist; do
        [ -f "$f" ] && cp -p "$f" "$dest/" && launchctl bootstrap "$domain" "$dest/$(basename "$f")"
      done
    fi
    echo "install-launchd: failed; the previous installation was kept" >&2
  fi
  [ -z "$staged" ] || discard_copy staging
  rm -rf "${work:?}"
  exit $rc
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

# --- render, before anything changes ---
path="$(dirname "$gh"):$(dirname "$run_bun"):$(dirname "$claude"):$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
for tmpl in "$repo_root"/launchd/*.plist.in; do
  job=$(basename "$tmpl" .plist.in)
  out="$work/new/$prefix.$job.plist"
  sed -e "s#@STATE_DIR@#$state_dir#g" -e "s#@INSTALL_ROOT@#$install_root#g" -e "s#@HOME@#$HOME#g" -e "s#@LABEL_PREFIX@#$prefix#g" \
    -e "s#@GHTKN_READ_APP@#$ghtkn_read_app#g" \
    -e "s#@BUN@#$run_bun#g" -e "s#@GH@#$gh#g" -e "s#@PATH@#$path#g" "$tmpl" > "$out"
  plutil -lint "$out" >/dev/null
done

# --- build here, copy as root ---
(cd "$repo_root/app" && NODE_USE_SYSTEM_CA=1 "$bun" install --frozen-lockfile && "$bun" run build)
# An earlier run killed between its two renames left only the previous copy.
if [ ! -e "$install_root" ] && [ -d "$previous" ]; then sudo mv "$previous" "$install_root"; fi
staged=1
discard_copy staging
sudo mkdir -m 700 "$staging"
sudo mkdir "$staging/app" "$staging/packages" "$staging/packages/core" "$staging/config"
# -L: node_modules/@hikae/ledger-core, and whatever a worktree tool linked, must not lead back to files the user can write.
for f in src webui package.json bun.lock bunfig.toml node_modules dist; do sudo cp -RL "$repo_root/app/$f" "$staging/app/$f"; done
for f in "$repo_root"/packages/core/*; do
  [ "$(basename "$f")" = node_modules ] || sudo cp -RL "$f" "$staging/packages/core/"
done
for f in scripts skills; do sudo cp -RL "$repo_root/$f" "$staging/$f"; done
sudo cp -L "$repo_root/config/config.toml" "$staging/config/config.toml"
for f in extensions config/deterministic-review.json AGENTS.md; do
  [ ! -e "$repo_root/$f" ] || sudo cp -RL "$repo_root/$f" "$staging/$f"
done
if [ -n "$copy_bun" ]; then
  sudo mkdir "$staging/bin"
  sudo cp -L "$bun_real" "$staging/bin/bun"
fi
sudo chown -R 0:0 "$staging"
sudo chmod -R u=rwX,go=rX "$staging"
bad=$(sudo find "$staging" \( ! -user 0 -o -perm -020 -o -perm -002 -o -type l \) -print)
[ -z "$bad" ] || die "not root-owned, writable by others, or a symlink in the copy: $bad"

# The replaced copy stays as .previous until the next run: workers still running have it as their working directory.
discard_copy previous
swapping=1
[ ! -e "$install_root" ] || sudo mv "$install_root" "$previous"
sudo mv "$staging" "$install_root"
echo "installed $install_root"

# --- switch launchd over ---
mkdir -p "$dest" "$state_dir/logs/review-poller"
for f in "$work"/new/*.plist; do
  [ ! -f "$dest/$(basename "$f")" ] || cp -p "$dest/$(basename "$f")" "$work/old/"
done
stopped=1
# Syncs and pollers moved into serve (app/src/scheduler.ts): unload their old agents.
for job in review-decide-gh review-direct-sync review-mention-sync review-request-sync review-task-sync review-team-poller; do
  launchctl bootout "$domain/$prefix.$job" 2>/dev/null && echo "unloaded $prefix.$job (now run by serve)" || true
  unlink_plist "$prefix.$job.plist"
done
for f in "$work"/new/*.plist; do
  label=$(basename "$f" .plist)
  stop "$label" || die "$label is still running"
done
if [ -n "$migrate" ]; then
  for d in logs review-artifacts delivery-artifacts repositories respond-workspaces; do
    [ -d "$from/$d" ] || continue
    mkdir -p "$state_dir/$d"
    cp -Rp "$from/$d/." "$state_dir/$d/"
  done
  # Last: a store in the state directory is what marks the data as moved.
  migrating=1
  "$bun" "$store_copy" copy "$from/$db" "$state_dir/$db"
  echo "copied $from/$db -> $state_dir/$db (the original is kept)"
fi
# After the copy, which needs the new store not to exist yet. Renamed into place: hooks read it at any moment.
[ ! -f "$state_record" ] || cp -p "$state_record" "$work/state-record"
recording=1
printf '%s\n' "$state_dir" > "$state_record.new"
mv -f "$state_record.new" "$state_record"
echo "recorded $state_dir in $state_record"
for f in "$work"/new/*.plist; do
  label=$(basename "$f" .plist)
  out="$dest/$label.plist"
  if printf '%s\n' "$disabled" | grep -qx "${label#"$prefix".}"; then
    unlink_plist "$label.plist"
    echo "disabled $label"
    continue
  fi
  cp "$f" "$out"
  launchctl bootstrap "$domain" "$out"
  echo "loaded $label -> $out"
done
