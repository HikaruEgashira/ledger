#!/usr/bin/env bash
# Verify the public bytes and the installation path a fresh consumer uses.
set -euo pipefail
version=$1
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
cd "$dir"
export BUN_INSTALL_CACHE_DIR="$dir/cache"
metadata="https://registry.npmjs.org/@hikae%2fledger-core/$version"
curl -fsSL "$metadata" -o metadata.json
url=$(jq -er '.dist.tarball' metadata.json)
expected=$(jq -er '.dist.integrity' metadata.json)
[[ "$url" == "https://registry.npmjs.org/@hikae/ledger-core/-/ledger-core-$version.tgz" ]]
curl -fsSL "$url" -o package.tgz
actual="sha512-$(openssl dgst -sha512 -binary package.tgz | openssl base64 -A)"
[[ "$actual" == "$expected" ]]
printf '{"name":"core-consumer-smoke","private":true,"dependencies":{"@hikae/ledger-core":"%s"}}\n' "$version" > package.json
bun install --registry https://registry.npmjs.org
tar -xzf package.tgz
diff -qr package node_modules/@hikae/ledger-core
bun --no-install -e '
  import * as core from "@hikae/ledger-core";
  for (const key of ["applyReview", "applyRelease", "answerRow", "applyIssue", "withStoredLabels", "toIssueCard"])
    if (typeof core[key] !== "function") throw Error("missing export " + key);
'
printf 'Verified %s %s\n' "$version" "$actual"
