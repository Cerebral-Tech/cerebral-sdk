#!/usr/bin/env bash
# Run the README of each example against a devnet of cerebral-node, with the
# SDK as it is built from this checkout.
#
# Usage: npm run test:examples -- [<cerebral-node checkout>]
#
# Without an argument the checkout is that of CEREBRAL_NODE_CHECKOUT. DEVNET_BIN
# names a folder with the built programs, and without it cargo builds them. With
# devnet.sh in that folder no checkout is needed. Each
# example with a readme.live.ts is installed and tested, one after the other,
# and then one is copied out of the repository and run there. README_PAUSE is a
# number of seconds that a reader takes before each block of commands. It needs
# Node 22.18 or later (of version 23, 23.6 or later).
#
# No CI job runs this: the SDK's has no checkout of cerebral-node.
set -euo pipefail
unset CDPATH # it leads cd to other folders

checkout="${1:-${CEREBRAL_NODE_CHECKOUT:-}}"
if [[ $# -gt 1 || -z "${checkout}${DEVNET_BIN:-}" ]]; then
  sed -n '5s/^# //p' "${BASH_SOURCE[0]}" >&2
  exit 2
fi
if [[ -n "${checkout}" ]]; then
  CEREBRAL_NODE_CHECKOUT="$(cd "${checkout}" && pwd)"
  export CEREBRAL_NODE_CHECKOUT
fi
sdk="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

npm --prefix "${sdk}" run --silent build
for test in "${sdk}"/examples/*/readme.live.ts; do
  cd "$(dirname "${test}")"
  npm install --silent --no-audit --no-fund
  npm test
done
node --test "${sdk}/examples/take-out.live.ts"
