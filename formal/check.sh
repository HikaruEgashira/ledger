#!/usr/bin/env bash
# One command for the whole check: proofs, no sorry / extra axioms, model.json up to date, core conformance.
# Run from anywhere: formal/check.sh. Needs elan (lean-toolchain pins the version) and Node >= 22.
set -euo pipefail
cd "$(dirname "$0")"
lake build
if grep -rnE '\bsorry\b|^axiom |native_decide|admit\b' Formal Formal.lean Conformance.lean; then
  echo "sorry / axiom / native_decide found" >&2; exit 1
fi
bad=$(lake env lean Axioms.lean | grep -vE "does not depend on any axioms|depends on axioms: \[(propext|Classical\.choice|Quot\.sound)(, (propext|Classical\.choice|Quot\.sound))*\]$" || true)
if [ -n "$bad" ]; then echo "unexpected axioms: $bad" >&2; exit 1; fi
lake env lean --run Conformance.lean > conformance/model.json.new
if ! cmp -s conformance/model.json conformance/model.json.new; then
  mv conformance/model.json.new conformance/model.json
  echo "conformance/model.json was stale; regenerated it — commit it and refresh any consumer that pins it" >&2
  exit 1
fi
rm conformance/model.json.new
(cd ../packages/core && { [ -d node_modules ] || npm ci --silent; } && npm run build --silent)
node conformance/check-core.mjs
node conformance/check-coverage.mjs
node conformance/check-docs.mjs
echo "formal: all proofs and conformance checks pass"
