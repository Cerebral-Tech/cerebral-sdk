#!/usr/bin/env bash
# Copy the golden vectors of cerebral-node into vectors/node/ and record
# their source commit and checksums, or check that the vendored copy still
# matches its recorded source.
#
# Usage:
#   scripts/refresh-vectors.sh <cerebral-node checkout> [<commit>]
#   scripts/refresh-vectors.sh --check <cerebral-node checkout>
#
# The copy is taken from the git object store at <commit> (default: the
# commit in vectors/SOURCE for --check, origin/holiday otherwise), so the
# working tree of the checkout does not matter. src/codec.test.ts fails when
# a vendored file no longer matches vectors/SHA256SUMS.
set -euo pipefail

VECTOR_PATH="crates/cerebral-consensus-core/tests/vectors"
FILES=(README.md consensus.json genesis.json signatures.json state.json transactions.json)

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
out="$root/vectors"

usage() {
  sed -n '6,8p' "${BASH_SOURCE[0]}" | sed 's/^# //' >&2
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

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
for f in "${FILES[@]}"; do
  git -C "$node_repo" show "$commit:$VECTOR_PATH/$f" >"$tmp/$f"
done

if $check; then
  for f in "${FILES[@]}"; do
    cmp -s "$tmp/$f" "$out/node/$f" || {
      echo "vectors/node/$f differs from cerebral-node $commit" >&2
      exit 1
    }
  done
  (cd "$out/node" && sha256sum -c --quiet ../SHA256SUMS)
  echo "vectors/node matches cerebral-node $commit"
  exit 0
fi

mkdir -p "$out/node"
rm -f "$out"/node/*
for f in "${FILES[@]}"; do
  cp "$tmp/$f" "$out/node/$f"
done
(cd "$out/node" && sha256sum "${FILES[@]}") >"$out/SHA256SUMS"
cat >"$out/SOURCE" <<EOF
repo=Cerebral-Tech/cerebral-node
commit=$commit
path=$VECTOR_PATH
EOF
echo "vectors/node refreshed from cerebral-node $commit"
