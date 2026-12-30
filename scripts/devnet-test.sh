#!/usr/bin/env bash
# Test the package against a devnet of cerebral-node on this machine: build
# it, start a devnet, run scripts/devnet-check.ts and scripts/gateway-check.ts
# and stop the devnet again.
#
# Usage: scripts/devnet-test.sh <cerebral-node checkout> [<script> [<argument>...]]
#
# With a script it runs that one alone, with the gateway's address, the
# devnet's genesis.bin and the arguments.
#
# The devnet is that of the checkout's scripts/devnet.sh, which builds the
# node's programs with cargo, or takes them from the folder that DEVNET_BIN
# names. The check needs Node 22.18 or later (of version 23, 23.6 or later),
# which runs a TypeScript file as it is. The devnet runs in a new folder,
# deleted once all has passed, and on ports from DEVNET_PORT, 28080 when not
# set, away from a devnet that a person runs on that script's own ports. On
# macOS a run takes half a minute longer when one on the same ports ended less
# than that before.
#
# No CI job runs this: the SDK's has no checkout of cerebral-node.
set -euo pipefail
unset CDPATH # it leads cd to other folders

if [[ $# -lt 1 || ! -f "$1/scripts/devnet.sh" ]]; then
  sed -n '6s/^# //p' "${BASH_SOURCE[0]}" >&2
  exit 2
fi
devnet="$(cd "$1" && pwd)/scripts/devnet.sh"
sdk="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
shift
export DEVNET_PORT="${DEVNET_PORT:-28080}" DEVNET_DIR
DEVNET_DIR="$(mktemp -d "${TMPDIR:-/tmp}/cerebral-devnet.XXXXXX")"

# Whether this passes, fails or is interrupted, the devnet is stopped. Ctrl-C
# ends the step under way too; a signal sent to this script alone is answered
# once that step has ended. `kill -9`, which nothing answers, leaves it running.
finish() {
  local code="$1"
  trap - EXIT
  trap '' INT QUIT TERM HUP
  bash "$devnet" down || code=1
  if [[ "$code" == 0 ]]; then
    rm -rf "${DEVNET_DIR:?}"
  else
    echo "devnet-test: failed; the devnet's folder is $DEVNET_DIR" >&2 || true # a closed terminal takes no words
  fi
  exit "$code"
}
trap 'finish $?' EXIT
trap 'finish 130' INT QUIT TERM HUP

npm --prefix "$sdk" run --silent build
bash "$devnet" up
on=("http://127.0.0.1:$((DEVNET_PORT + 10))" "$DEVNET_DIR/genesis.bin")
if [[ $# -gt 0 ]]; then
  node "$1" "${on[@]}" "${@:2}"
else
  node "$sdk/scripts/devnet-check.ts" "${on[@]}"
  node "$sdk/scripts/gateway-check.ts" "${on[@]}"
fi
