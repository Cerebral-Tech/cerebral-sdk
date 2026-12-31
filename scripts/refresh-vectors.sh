#!/usr/bin/env bash
# Copy the golden vectors of cerebral-node into vectors/node/ and write
# src/node.generated.ts from the same commit, or check that both still are what
# cerebral-node holds at the commit vectors/SOURCE names.
#
# Usage:
#   scripts/refresh-vectors.sh <cerebral-node checkout> [<commit>]
#   scripts/refresh-vectors.sh --check <cerebral-node checkout>
#
# The copy is taken from the git object store at <commit> (default:
# origin/holiday), so the working tree of the checkout does not matter. Every
# file of the node's vectors folder is copied, so none that the node adds is
# left behind, and nothing is written here before all of it has been read.
# src/codec.test.ts fails when a vendored file no longer matches
# vectors/SHA256SUMS, or when the generated module names another commit than
# vectors/SOURCE.
#
# src/node.generated.ts holds the node values the SDK restates: each limit of
# the block codec and of the genesis reader from its `pub const` in the
# node's source (or, for the two the genesis decoder writes as a literal,
# from that line), the reason code of each ADR-011 row a builder checks from
# the ADR's rule tables, and every reason code of the node's interface from
# its docs/api.md, for the SDK's code to import.
set -euo pipefail
unset CDPATH # it leads cd to other folders

VECTOR_PATH="crates/cerebral-consensus-core/tests/vectors"
ADR_011="docs/adr/adr-011-transaction-model.md"
API_MD="docs/api.md"
PHASES_RS="crates/cerebral-consensus-core/src/message.rs"
GENESIS_RS="crates/cerebral-state/src/genesis.rs"
GENERATED="src/node.generated.ts"

# The SDK's name for each node value, the node's name for it, then what it is.
# The one list of them: src/node.generated.ts is written from it, and the SDK
# imports the values from the generated module.
LIMITS=(
  "COMMIT_CERTIFICATE_VERSION COMMIT_CERTIFICATE_VERSION Version of a commit certificate, the only one a decoder accepts."
  "BLOCK_PAYLOAD_VERSION BLOCK_PAYLOAD_VERSION Version of a block payload, the only one a decoder accepts."
  "MAX_FRAME_BYTES MAX_FRAME_BYTES Largest gossip frame, and so the largest block, committed block or block payload."
  "MAX_CERTIFICATE_SIGNERS MAX_CERTIFICATE_SIGNERS Most signers of one commit certificate."
  "MAX_BLOCKS_PER_RESPONSE MAX_BLOCKS_PER_RESPONSE Most committed blocks in one block response."
  "MAX_BLOCK_RESPONSE_BYTES SYNC_RESPONSE_BUDGET_BYTES Largest block response: a frame less 1,024 bytes for the transport."
  "BLOCK_REQUEST_BYTES BLOCK_REQUEST_BYTES Bytes of a block request."
  "ENVELOPE_VERSION ENVELOPE_VERSION Version of a consensus envelope, which a validator's commit signs."
  "PHASE_CER_COMMIT PhaseTag::CerCommit Phase tag of a commit, the message a certificate collects."
  "GENESIS_FORMAT_VERSION GENESIS_FORMAT_VERSION Format version of a genesis file, the only one its reader accepts."
  "MAX_NETWORK_NAME_BYTES MAX_NETWORK_NAME_BYTES Most bytes of a network's name in its genesis file."
  "MAX_GENESIS_VALIDATORS MAX_GENESIS_VALIDATORS Most validators of a genesis file."
  "MAX_GENESIS_ACCOUNTS MAX_GENESIS_ACCOUNTS Most accounts of a genesis file's initial ledger."
  "MAX_REGISTRY_AUTHORITIES MAX_REGISTRY_AUTHORITIES Most registry authorities of a genesis file."
  "ACCOUNT_BYTES ACCOUNT_BYTES Bytes of an encoded scheme 0 account: its scheme byte and its 32-byte key."
  "ACCOUNT_BYTES_SCHEME_1 ACCOUNT_BYTES_SCHEME_1 Bytes of an encoded scheme 1 account: its scheme byte and its 33-byte compressed key."
  "MAX_GENESIS_SCHEMES genesis:enabled_schemes Most key schemes a genesis file enables, a literal of the node's genesis decoder."
  "MAX_GENESIS_ENABLED_KINDS genesis:enabled_kinds Most transaction kinds a genesis file enables, a literal of the node's genesis decoder."
)
# The ADR-011 rows whose reason code a builder checks (RULE_REASONS).
ROWS=(IP1 IP2 PP1 PP2 PP4 MC1 MC2 MC3 MC4 ML3 NR1 NR2 NR3 NR4)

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

# The value of the node's `pub const <name>` at the commit, defined once in its
# crates: an integer, another such constant, or the sum or difference of two of
# either.
node_const() {
  local name="$1" lines expr left op right
  lines="$(git -C "$node_repo" grep -h -E "^pub const $name: [a-z0-9]+ = " "$commit" -- crates || true)"
  if [[ -z "$lines" || "$(printf '%s\n' "$lines" | wc -l | tr -d ' ')" != 1 ]]; then
    echo "cerebral-node $commit: no single definition of $name" >&2
    return 1
  fi
  expr="${lines#*= }"
  expr="${expr%;}"
  if [[ "$expr" =~ ^[0-9_]+$ ]]; then
    echo "${expr//_/}"
  elif [[ "$expr" =~ ^([A-Z0-9_]+)\ ([-+])\ ([A-Z0-9_]+)$ ]]; then
    op="${BASH_REMATCH[2]}"
    right="${BASH_REMATCH[3]}"
    left="$(node_operand "${BASH_REMATCH[1]}")" || return 1
    right="$(node_operand "$right")" || return 1
    if [[ "$op" == "-" ]]; then
      echo $((left - right))
    else
      echo $((left + right))
    fi
  else
    echo "cerebral-node $commit: $name = $expr is not a form this script reads" >&2
    return 1
  fi
}

# One side of a sum or a difference: an integer, or a constant's name.
node_operand() {
  if [[ "$1" =~ ^[0-9][0-9_]*$ ]]; then
    echo "${1//_/}"
  else
    node_const "$1"
  fi
}

# The reason code of an ADR-011 row: the code in backticks that ends its one
# table line, as in "| IP1 | \`amount\` is 0 | \`zero_amount\` |".
row_reason() {
  local row="$1" lines last
  lines="$(git -C "$node_repo" show "$commit:$ADR_011" | grep -E "^\| $row \|" || true)"
  if [[ -z "$lines" || "$(printf '%s\n' "$lines" | wc -l | tr -d ' ')" != 1 ]]; then
    echo "cerebral-node $commit: no single row $row in $ADR_011" >&2
    return 1
  fi
  lines="${lines%|}"
  last="${lines##*|}"
  if [[ ! "$last" =~ ^\ *\`([a-z_]+)\`\ *$ ]]; then
    echo "cerebral-node $commit: row $row of $ADR_011 ends in no reason code" >&2
    return 1
  fi
  echo "${BASH_REMATCH[1]}"
}

# The value of the node's PhaseTag variant of that name at the commit, from its
# one line "CerCommit = 18," in the enum.
phase_tag() {
  local name="$1" lines
  lines="$(git -C "$node_repo" show "$commit:$PHASES_RS" | grep -E "^[[:space:]]+$name = [0-9]+,$" || true)"
  if [[ -z "$lines" || "$(printf '%s\n' "$lines" | wc -l | tr -d ' ')" != 1 ]]; then
    echo "cerebral-node $commit: no single PhaseTag::$name in $PHASES_RS" >&2
    return 1
  fi
  lines="${lines##*= }"
  echo "${lines%,}"
}

# A limit the node's genesis decoder writes as a literal where it reads a
# field, with no constant naming it: the number in the field's one line,
# "let enabled_schemes = r.var_bytes(256, ...)" or "enabled_kinds:
# r.var_bytes(256, W)?", so a refresh takes a change of it in the node.
genesis_literal() {
  local field="$1" lines
  lines="$(git -C "$node_repo" show "$commit:$GENESIS_RS" |
    grep -E "^[[:space:]]+(let )?$field( =|:) r\.var_bytes\([0-9_]+, " || true)"
  if [[ -z "$lines" || "$(printf '%s\n' "$lines" | wc -l | tr -d ' ')" != 1 ]]; then
    echo "cerebral-node $commit: no single read of $field in $GENESIS_RS" >&2
    return 1
  fi
  lines="${lines#*var_bytes(}"
  lines="${lines%%,*}"
  echo "${lines//_/}"
}

# A node value by the node's name for it: a PhaseTag variant, a literal of the
# genesis decoder (genesis:<field>) or a `pub const`.
node_value() {
  if [[ "$1" == PhaseTag::* ]]; then
    phase_tag "${1#PhaseTag::}"
  elif [[ "$1" == genesis:* ]]; then
    genesis_literal "${1#genesis:}"
  else
    node_const "$1"
  fi
}

# Every reason code of the node's interface, in order: the first column of the
# table under "## Reason codes" in its docs/api.md, which the node's test
# docs_api_md_matches_the_router holds to its router.
api_reasons() {
  local codes
  # The backticks are awk's text, the Markdown code marks around each code.
  # shellcheck disable=SC2016
  codes="$(git -C "$node_repo" show "$commit:$API_MD" |
    awk '/^## Reason codes/ { on = 1; next } /^## / { on = 0 } on && /^\| `[a-z_]+` \|/ { sub(/^\| `/, ""); sub(/`.*/, ""); print }')"
  if [[ -z "$codes" ]]; then
    echo "cerebral-node $commit: no reason codes under \"## Reason codes\" in $API_MD" >&2
    return 1
  fi
  printf '%s\n' "$codes"
}

# Read every node value once: NAMES, NODE_NAMES, DOCS and VALUES (one for each
# LIMITS entry), REASONS (one for each row of ROWS) and CODES.
read_values() {
  local entry rest value
  NAMES=()
  NODE_NAMES=()
  DOCS=()
  VALUES=()
  REASONS=()
  CODES=()
  for entry in "${LIMITS[@]}"; do
    rest="${entry#* }"
    NAMES+=("${entry%% *}")
    NODE_NAMES+=("${rest%% *}")
    DOCS+=("${rest#* }")
    value="$(node_value "${rest%% *}")" || return 1
    VALUES+=("$value")
  done
  for entry in "${ROWS[@]}"; do
    value="$(row_reason "$entry")" || return 1
    REASONS+=("$value")
  done
  value="$(api_reasons)" || return 1
  while IFS= read -r entry; do
    CODES+=("$entry")
  done <<<"$value"
}

# src/node.generated.ts for the commit, on stdout: the same values as a module
# that the SDK imports, so each is defined once. The backticks in its format
# strings are the code marks of the doc comments it writes.
# shellcheck disable=SC2016
generated() {
  local i
  printf '%s\n' "// Generated by scripts/refresh-vectors.sh from cerebral-node $commit." \
    "// Do not edit: run the script." \
    "" "/** The cerebral-node commit these values were read from. */" "export const NODE_SOURCE = '$commit';"
  for i in "${!NAMES[@]}"; do
    printf '\n/** %s The node'"'"'s `%s`. */\nexport const %s = %s;\n' "${DOCS[$i]}" "${NODE_NAMES[$i]}" "${NAMES[$i]}" "${VALUES[$i]}"
  done
  printf '\n/** The reason code of each ADR-011 row a builder checks, from the row'"'"'s line in `%s`. */\n' "$ADR_011"
  printf 'export const RULE_REASONS = {\n'
  for i in "${!ROWS[@]}"; do
    printf "  %s: '%s',\n" "${ROWS[$i]}" "${REASONS[$i]}"
  done
  printf '} as const;\n\n/** Every reason code of the node'"'"'s interface, from the table "Reason codes" of `%s`. */\n' "$API_MD"
  printf 'export const NODE_REASONS = [\n'
  for i in "${!CODES[@]}"; do
    printf "  '%s',\n" "${CODES[$i]}"
  done
  printf '] as const;\n'
}

# All that a refresh writes, made in a folder of its own first.
tmp="$(mktemp -d "${TMPDIR:-/tmp}/cerebral-vectors.XXXXXX")"
trap 'rm -rf "${tmp:?}"' EXIT
mkdir "$tmp/node"
FILES=()
while IFS= read -r file; do
  file="${file#"$VECTOR_PATH/"}"
  git -C "$node_repo" show "$commit:$VECTOR_PATH/$file" >"$tmp/node/$file"
  FILES+=("$file")
done < <(git -C "$node_repo" ls-tree -r --name-only "$commit" "$VECTOR_PATH/")
if [[ ${#FILES[@]} -eq 0 ]]; then
  echo "cerebral-node $commit has no files under $VECTOR_PATH" >&2
  exit 1
fi
(cd "$tmp/node" && sha256sum "${FILES[@]}") >"$tmp/SHA256SUMS"
cat >"$tmp/SOURCE" <<EOF
repo=Cerebral-Tech/cerebral-node
commit=$commit
path=$VECTOR_PATH
EOF
read_values
generated >"$tmp/node.generated.ts"

if $check; then
  same=true
  for made in node SHA256SUMS SOURCE; do
    diff -rq "$tmp/$made" "$out/$made" >&2 || same=false
  done
  diff -q "$tmp/node.generated.ts" "$root/$GENERATED" >&2 || same=false
  if ! $same; then
    echo "not what cerebral-node $commit gives; a refresh writes it" >&2
    exit 1
  fi
  echo "vectors/ and $GENERATED match cerebral-node $commit"
  exit 0
fi

rm -rf "${out:?}/node"
cp -R "$tmp/node" "$tmp/SHA256SUMS" "$tmp/SOURCE" "$out/"
cp "$tmp/node.generated.ts" "$root/$GENERATED"
echo "vectors/ and $GENERATED written from cerebral-node $commit"
