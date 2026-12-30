#!/usr/bin/env bash
# Copy the gateway's OpenAPI document of cerebral-node into contract/ and write
# src/gateway.generated.ts from it, or check that both still are what
# cerebral-node holds at the commit contract/SOURCE names.
#
# Usage:
#   scripts/refresh-contract.sh <cerebral-node checkout> [<commit>]
#   scripts/refresh-contract.sh --check <cerebral-node checkout>
#
# The copy is taken from the git object store at <commit> (default:
# origin/holiday), so the working tree of the checkout does not matter. It
# needs Node 22.18 or later (of version 23, 23.6 or later), which runs the
# generator's TypeScript as it is. scripts/contract.test.ts fails when the copy
# no longer matches contract/SHA256SUMS, or when the generated module is not
# what the generator writes from the copy.
set -euo pipefail
unset CDPATH # it leads cd to other folders

DOCUMENT="docs/openapi.json"
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
out="$root/contract"

usage() {
  sed -n '7,8p' "${BASH_SOURCE[0]}" | sed 's/^# //' >&2
  exit 2
}

check=false
if [[ "${1:-}" == "--check" ]]; then
  check=true
  shift
fi
[[ $# -ge 1 ]] || usage
node_repo="$1"
git -C "$node_repo" rev-parse --git-dir >/dev/null

if $check; then
  commit="$(sed -n 's/^commit=//p' "$out/SOURCE")"
else
  commit="$(git -C "$node_repo" rev-parse "${2:-origin/holiday}^{commit}")"
fi

# All that a refresh writes, made in a folder of its own first.
tmp="$(mktemp -d "${TMPDIR:-/tmp}/cerebral-contract.XXXXXX")"
clean() {
  rm -f "$tmp/openapi.json" "$tmp/SHA256SUMS" "$tmp/SOURCE" "$tmp/gateway.generated.ts"
  rmdir "$tmp"
}
trap clean EXIT
git -C "$node_repo" show "$commit:$DOCUMENT" >"$tmp/openapi.json"
(cd "$tmp" && sha256sum openapi.json) >"$tmp/SHA256SUMS"
cat >"$tmp/SOURCE" <<EOF
repo=Cerebral-Tech/cerebral-node
commit=$commit
path=$DOCUMENT
EOF
node "$root/scripts/generate-gateway.ts" "$tmp/openapi.json" "$commit" >"$tmp/gateway.generated.ts"

if $check; then
  same=true
  for made in openapi.json SHA256SUMS SOURCE; do
    diff -q "$tmp/$made" "$out/$made" >&2 || same=false
  done
  diff -q "$tmp/gateway.generated.ts" "$root/src/gateway.generated.ts" >&2 || same=false
  if ! $same; then
    echo "not what cerebral-node $commit gives; a refresh writes it" >&2
    exit 1
  fi
  echo "contract/ and src/gateway.generated.ts match cerebral-node $commit"
  exit 0
fi

mkdir -p "$out"
cp "$tmp/openapi.json" "$tmp/SHA256SUMS" "$tmp/SOURCE" "$out/"
cp "$tmp/gateway.generated.ts" "$root/src/gateway.generated.ts"
echo "contract/ and src/gateway.generated.ts written from cerebral-node $commit"
