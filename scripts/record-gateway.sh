#!/usr/bin/env bash
# Record a devnet's answers into recordings/gateway.json, which
# src/recordings.test.ts runs the client against, in CI with no node.
#
# Usage: scripts/record-gateway.sh <cerebral-node checkout>
#
# Run it when the contract in contract/ changes. It starts a devnet as
# scripts/devnet-test.sh does, with the same settings, and stops it again. The
# keys are fixed test keys; the ids are those of the one run.
set -euo pipefail
unset CDPATH # it leads cd to other folders

if [[ $# -ne 1 || ! -f "$1/scripts/devnet.sh" ]]; then
  sed -n '5s/^# //p' "${BASH_SOURCE[0]}" >&2
  exit 2
fi
node_repo="$(cd "$1" && pwd)"
sdk="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
exec "$sdk/scripts/devnet-test.sh" "$node_repo" "$sdk/scripts/record-gateway.ts" \
  "$(git -C "$node_repo" rev-parse HEAD)" "$sdk/recordings/gateway.json"
