#!/usr/bin/env bash
# Run audit-push.sh against a stand-in gh that serves fixture reviews.
#
# Each case writes the pull request, its reviews and the commit's pull
# request list into a fixture directory, runs the audit with DRY_RUN=1 so
# nothing is opened, and checks the exit status and, where it matters, the
# reason printed. Needs bash and jq only; no network and no token.
#
# Usage: .github/scripts/test-audit-push.sh

set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
audit="$here/audit-push.sh"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

head_sha=2222222222222222222222222222222222222222
old_head=1111111111111111111111111111111111111111
merge_sha=3333333333333333333333333333333333333333

mkdir -p "$work/bin"

# Stand-in gh. Serves "gh api <path> [--paginate] [--jq <filter>]" from
# $FIXTURE, and fails every call when $FIXTURE/fail exists.
cat >"$work/bin/gh" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
if [ "$1" != "api" ]; then
    echo "stand-in gh: unexpected command: $*" >&2
    exit 64
fi
shift
path="" filter="."
while [ "$#" -gt 0 ]; do
    case "$1" in
        --paginate) shift ;;
        --jq) filter="$2"; shift 2 ;;
        *) path="$1"; shift ;;
    esac
done
if [ -e "$FIXTURE/fail" ]; then
    echo "stand-in gh: HTTP 502: Bad Gateway ($path)" >&2
    exit 1
fi
case "$path" in
    */commits/*/pulls) file="$FIXTURE/commit-pulls.json" ;;
    */pulls/*/reviews) file="$FIXTURE/reviews.json" ;;
    */pulls/*) file="$FIXTURE/pull.json" ;;
    *) echo "stand-in gh: no fixture for $path" >&2; exit 65 ;;
esac
jq -rc "$filter" "$file"
STUB

# Stand-in sleep, so the retry loop costs nothing.
printf '#!/bin/sh\nexit 0\n' >"$work/bin/sleep"
chmod +x "$work/bin/gh" "$work/bin/sleep"

# review <user> <state> <commit> <minute>
review() {
    jq -nc --arg u "$1" --arg s "$2" --arg c "$3" --arg m "$4" \
        '{user: {login: $u}, state: $s, commit_id: $c,
          submitted_at: "2026-11-30T10:\($m):00Z"}'
}

# fixture <name> [review lines...]: pull request 7 by alice, merged by bob.
fixture() {
    local dir="$work/$1"
    shift
    mkdir -p "$dir"
    jq -nc --arg merge "$merge_sha" --arg head "$head_sha" \
        '[{number: 7, user: {login: "alice"}, head: {sha: $head},
           html_url: "https://github.com/example/repo/pull/7",
           merged_at: "2026-11-30T11:00:00Z", base: {ref: "main"},
           merge_commit_sha: $merge}]' >"$dir/commit-pulls.json"
    jq -nc '{number: 7, merged_by: {login: "bob"}}' >"$dir/pull.json"
    if [ "$#" -gt 0 ]; then
        printf '%s\n' "$@" | jq -s . >"$dir/reviews.json"
    else
        echo '[]' >"$dir/reviews.json"
    fi
}

passed=0
failed=0

# check <name> <expected exit> [text the output must contain]
check() {
    local name="$1" want="$2" text="${3:-}" out status=0
    out=$(FIXTURE="$work/$name" PATH="$work/bin:$PATH" DRY_RUN=1 \
        REPO=example/repo SHA="$merge_sha" BRANCH=main \
        bash "$audit" 2>&1) || status=$?
    if [ "$status" -ne "$want" ]; then
        echo "FAIL $name: exit $status, want $want"
        printf '%s\n' "$out" | sed 's/^/    /'
        failed=$((failed + 1))
        return
    fi
    if [ -n "$text" ] && ! grep -qF -- "$text" <<<"$out"; then
        echo "FAIL $name: output lacks \"$text\""
        printf '%s\n' "$out" | sed 's/^/    /'
        failed=$((failed + 1))
        return
    fi
    echo "ok   $name"
    passed=$((passed + 1))
}

fixture merger-approves-head "$(review bob APPROVED "$head_sha" 05)"
check merger-approves-head 0 "approved by: bob"

fixture other-approves-head "$(review carol APPROVED "$head_sha" 05)"
check other-approves-head 0 "approved by: carol"

fixture approve-then-comment \
    "$(review carol APPROVED "$head_sha" 05)" \
    "$(review carol COMMENTED "$head_sha" 06)"
check approve-then-comment 0 "approved by: carol"

fixture approve-earlier-head-only "$(review carol APPROVED "$old_head" 05)"
check approve-earlier-head-only 1 "no approval of its head commit"

fixture author-approves "$(review alice APPROVED "$head_sha" 05)"
check author-approves 1 "no approval of its head commit"

fixture approve-then-dismissed \
    "$(review carol APPROVED "$head_sha" 05)" \
    "$(review carol DISMISSED "$head_sha" 06)"
check approve-then-dismissed 1 "no approval of its head commit"

fixture approve-then-changes \
    "$(review carol APPROVED "$head_sha" 05)" \
    "$(review carol CHANGES_REQUESTED "$head_sha" 06)"
check approve-then-changes 1 "no approval of its head commit"

fixture no-reviews
check no-reviews 1 "no approval of its head commit"

fixture reads-fail
touch "$work/reads-fail/fail"
check reads-fail 1 "could not read the pull requests of the commit"

fixture direct-push
echo '[]' >"$work/direct-push/commit-pulls.json"
check direct-push 1 "arrived by a direct push"

echo "$passed passed, $failed failed"
[ "$failed" -eq 0 ]
