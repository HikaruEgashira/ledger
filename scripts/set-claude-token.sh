#!/bin/sh
# Store the `claude setup-token` token as one line of ~/.config/secrets/env.age (decrypt -> replace -> re-encrypt).
# The plaintext only flows through pipes and shell variables, never a temporary file. Also records the issue date
# (CLAUDE_CODE_OAUTH_TOKEN_ISSUED_AT) so ledger can warn before the one-year expiry.
set -eu
dir=${LEDGER_SECRETS_DIR:-$HOME/.config/secrets}
id="$dir/age-se.txt"
env="$dir/env.age"
[ -r "$id" ] || { echo "missing $id (dotfiles: age-plugin-se keygen)" >&2; exit 1; }
if [ "${1:-}" != "--paste" ]; then
  echo "claude setup-token を実行する。表示された token をこの後で貼る。" >&2
  claude setup-token </dev/tty >/dev/tty 2>&1 || true
fi
printf 'token を貼って Enter: ' >&2
stty -echo 2>/dev/null || true
IFS= read -r token
stty echo 2>/dev/null || true
echo >&2
token=$(printf '%s' "$token" | tr -d '[:space:]')
case "$token" in sk-ant-oat*) ;; *) echo "token の形式ではない (sk-ant-oat...)" >&2; exit 1 ;; esac
rcpt=$(age-plugin-se recipients -i "$id")
old=""
[ -f "$env" ] && old=$(age -d -i "$id" "$env")
umask 077
{
  [ -n "$old" ] && printf '%s\n' "$old" | grep -v -e '^CLAUDE_CODE_OAUTH_TOKEN=' -e '^CLAUDE_CODE_OAUTH_TOKEN_ISSUED_AT=' || true
  printf 'CLAUDE_CODE_OAUTH_TOKEN=%s\n' "$token"
  printf 'CLAUDE_CODE_OAUTH_TOKEN_ISSUED_AT=%s\n' "$(date -u +%Y-%m-%d)"
} | age -e -r "$rcpt" -o "$env.new"
unset token old
[ -f "$env" ] && cp -p "$env" "$env.bak"
mv "$env.new" "$env"
echo "env.age を更新した（旧版は env.age.bak）。ledger は次の claude の起動から使う。" >&2
