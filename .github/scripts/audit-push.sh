#!/usr/bin/env bash
# Report a commit on the default branch that reached it without review.
#
# Runs after every push to main. The pushed commit passes when it is the merge
# of a pull request into main whose head commit carries an approving review
# from an account other than the pull request's author. The approver may be
# the account that merged it. Anything else, a direct push or a failed read
# included, opens an issue in the same repository and fails the run, so the
# miss shows on the commit and in the issue list.
#
# This is a detective control. Branch rules prevent the merge; this script
# records the ones that got through. The canonical copy lives in
# Cerebral-Tech/cerebral-infra under .github/scripts/, and each repository
# carries an identical copy because private repositories on this plan cannot
# call each other's workflows.
#
# Environment:
#   GH_TOKEN   token with contents and pull-requests read, issues write
#   REPO       owner/name, from github.repository
#   SHA        pushed commit, from github.sha
#   BRANCH     branch the push landed on (default: main)
#   PUSHER     account that pushed, from github.actor (reported only)
#   RUN_URL    link to the workflow run (reported only)
#   DRY_RUN=1  print the verdict and the issue, open nothing
#
# Exit: 0 reviewed, 1 unreviewed (issue opened or already open), 2 usage.

set -euo pipefail

: "${REPO:?REPO is required (owner/name)}"
: "${SHA:?SHA is required}"
BRANCH="${BRANCH:-main}"
PUSHER="${PUSHER:-unknown}"
RUN_URL="${RUN_URL:-}"
DRY_RUN="${DRY_RUN:-0}"
short="${SHA::7}"

if ! [[ "$SHA" =~ ^[0-9a-f]{40}$ ]]; then
    echo "::error::SHA must be a full 40-character commit id" >&2
    exit 2
fi

# The commit-to-pull-request index can trail the merge by a few seconds.
# Prints the merged pull request, or nothing when there is none. Returns 3
# when a read failed and no pull request was found: the caller runs this in
# a command substitution, where bash turns set -e off, so the status of
# every gh call is tested here.
find_pr() {
    local attempt pr read_failed=0
    for attempt in 1 2 3 4; do
        if pr=$(gh api "repos/$REPO/commits/$SHA/pulls" \
            --jq "[.[] | select(.merged_at != null and .base.ref == \"$BRANCH\" and .merge_commit_sha == \"$SHA\")] | first // empty"); then
            if [ -n "$pr" ]; then
                printf '%s\n' "$pr"
                return 0
            fi
        else
            read_failed=1
        fi
        if [ "$attempt" -lt 4 ]; then sleep 10; fi
    done
    if [ "$read_failed" -eq 1 ]; then
        return 3
    fi
    return 0
}

reason=""
pr_line="none"
find_status=0
pr=$(find_pr) || find_status=$?

if [ "$find_status" -ne 0 ]; then
    reason="The audit could not read the pull requests of the commit, so it cannot show that the change was reviewed."
elif [ -z "$pr" ]; then
    reason="The commit is not the merge of a pull request into $BRANCH, so it arrived by a direct push."
else
    number=$(jq -r '.number' <<<"$pr")
    author=$(jq -r '.user.login' <<<"$pr")
    head=$(jq -r '.head.sha' <<<"$pr")
    pr_url=$(jq -r '.html_url' <<<"$pr")
    merger=$(gh api "repos/$REPO/pulls/$number" --jq '.merged_by.login // empty')
    pr_line="$pr_url (author $author, merged by ${merger:-unknown}, head ${head::7})"

    # Latest decisive review per account. A COMMENTED review leaves an
    # earlier decision standing, as it does on GitHub.
    approvers=$(gh api --paginate "repos/$REPO/pulls/$number/reviews" \
            --jq '.[] | {user: .user.login, state, commit: .commit_id, at: .submitted_at}' \
        | jq -rs --arg author "$author" --arg merger "$merger" --arg head "$head" '
            map(select(.state == "APPROVED" or .state == "CHANGES_REQUESTED" or .state == "DISMISSED"))
            | group_by(.user) | map(sort_by(.at) | last)
            | map(select(.state == "APPROVED" and .commit == $head
                         and .user != $author))
            | map(.user) | join(" ")')

    if [ -z "$approvers" ]; then
        reason="Pull request #$number was merged with no approval of its head commit ${head::7} from an account other than its author ($author)."
    fi
fi

if [ -z "$reason" ]; then
    echo "$short on $BRANCH: reviewed. Pull request $pr_line, approved by: $approvers"
    exit 0
fi

title="Unreviewed change on $BRANCH: $short"
body=$(cat <<EOF
Commit [\`$short\`](https://github.com/$REPO/commit/$SHA) reached \`$BRANCH\` without the review the merge rules require.

- Finding: $reason
- Pull request: $pr_line
- Pushed by: $PUSHER
- Audit run: ${RUN_URL:-not recorded}

To close this issue, either have a second account review the change in a follow-up pull request and link it here, or record here why the change stands without review.
EOF
)

echo "::error::$short on $BRANCH: $reason"

if [ "$DRY_RUN" = "1" ]; then
    printf 'DRY RUN, would open issue:\n%s\n\n%s\n' "$title" "$body"
    exit 1
fi

existing=$(gh issue list --repo "$REPO" --state open --search "\"$title\" in:title" \
    --json number,title --jq "map(select(.title == \"$title\")) | first | .number // empty")
if [ -n "$existing" ]; then
    echo "Issue #$existing already records this commit."
    exit 1
fi

gh issue create --repo "$REPO" --title "$title" --body "$body"
exit 1
