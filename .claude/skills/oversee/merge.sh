#!/bin/bash
# The merge of the overseer: merge.sh <N> <coversSha>, from the root of the checkout. It merges PR N of the repo of
# the checkout with a merge commit, only while its head is coversSha. Exit 0: merged. Else the reason is on stderr,
# and the exit code is 1.
#
# A PR in no GitHub stack merges through gh pr merge. GitHub refuses that merge for a PR of a stack: it merges through
# the asynchronous merge REST API, as in the runner (packages/runner/src/merge-async.ts, docs/runner.md "The merge
# check"). The async merge also merges each open PR below in the stack, so merge.sh sends it only when each PR below is
# merged: a PR above an open PR of its stack waits for it.
#
# MERGE_POLL_INTERVAL and MERGE_POLL_LIMIT: the seconds between two reads of the result, and the seconds after which
# merge.sh stops with "still pending". A second call is then safe: GitHub gives the pending merge again. The same
# applies when merge.sh says "the result is not known": GitHub can have the merge.
set -u
n=${1:-}
sha=${2:-}
[[ $n =~ ^[1-9][0-9]*$ && $sha =~ ^[0-9a-f]{40}$ ]] || { echo "usage: merge.sh <N> <coversSha>" >&2; exit 1; }
interval=${MERGE_POLL_INTERVAL:-2}
limit=${MERGE_POLL_LIMIT:-60}
[[ $interval =~ ^[1-9][0-9]*$ && $limit =~ ^[0-9]+$ ]] || { echo "merge.sh: MERGE_POLL_INTERVAL and MERGE_POLL_LIMIT are whole seconds" >&2; exit 1; }
pull="repos/{owner}/{repo}/pulls/$n"
err=$(mktemp)
trap 'rm -f "$err"' EXIT

refuse() { echo "merge.sh: $*" >&2; exit 1; }
# What gh printed on stderr, on one line.
why() { tr '\n' ' ' <"$err" | sed 's/ *$//'; }

# The stack of the PR: "plain" for a PR in no stack, else the number of the stack and the position of the PR in it.
stack=$(gh api "$pull" --jq '.stack | if . == null then "plain" else "\(.number) \(.position)" end' 2>"$err") \
  || refuse "cannot read the stack of PR #$n: $(why)"
if [ "$stack" = plain ]; then
  gh pr merge "$n" --merge --match-head-commit "$sha" || exit 1
  exit 0
fi
[[ $stack =~ ^([1-9][0-9]*)\ ([1-9][0-9]*)$ ]] || refuse "GitHub gave the stack \"$stack\" for PR #$n: this shape is not known"
number=${BASH_REMATCH[1]}
position=${BASH_REMATCH[2]}

# The PRs of the stack from its bottom to its top, each as <number>:<merged>. Each PR below must be merged. A PR with
# no merged_at, or with one that is not null or text, is not a known shape.
merged='if has("merged_at") | not then "missing" elif .merged_at == null then false elif (.merged_at | type) == "string" then true else "unknown" end'
prs=$(gh api "repos/{owner}/{repo}/stacks/$number" --jq ".pull_requests | map(\"\\(.number):\\($merged)\") | join(\" \")" 2>"$err") \
  || refuse "cannot read the stack $number of PR #$n: $(why)"
read -r -a list <<<"$prs"
known=1
for pr in "${list[@]}"; do [[ $pr =~ ^[1-9][0-9]*:(true|false)$ ]] || known=0; done
[[ $known = 1 && ${list[position - 1]:-} == "$n":* ]] \
  || refuse "GitHub gave the pull requests \"$prs\" for the stack $number, with PR #$n at position $position: this shape is not known"
for pr in "${list[@]:0:position-1}"; do
  [[ $pr == *:true ]] || refuse "PR #$n is in a stack above PR #${pr%%:*}, which is not merged: the async merge also merges each open PR below"
done

# The status, details.uuid, details.expected_head_sha and details.message of a response of the async merge.
result() {
  mapfile -t fields < <(python3 -c '
import json, sys
try:
    body = json.loads(sys.argv[1])
except ValueError:
    body = None
body = body if isinstance(body, dict) else {}
details = body.get("details") if isinstance(body.get("details"), dict) else {}
for value in (body.get("status"), details.get("uuid"), details.get("expected_head_sha"), details.get("message")):
    print(" ".join(value.split()) if isinstance(value, str) and value.strip() else "-")
' "$1")
  status=${fields[0]:--} uuid=${fields[1]:--} expected=${fields[2]:--} message=${fields[3]:--}
}

# The async merge failed, with the reason of GitHub. With a head that is not coversSha, the reason is the moved head.
failed() {
  local head
  head=$(gh api "$pull" --jq '.head.sha' 2>/dev/null)
  if [[ $head =~ ^[0-9a-f]{40}$ && $head != "$sha" ]]; then
    refuse "the head moved: the head of PR #$n is $head, not $sha: $1"
  fi
  refuse "the async merge of PR #$n failed: $1"
}

body=$(gh api -X PUT "$pull/merge-async" -f merge_method=merge -f merge_action=direct_merge -f "sha=$sha" 2>"$err")
put=$?
puterr=$(why)
result "$body"
# 202, or 409 with the pending merge of an earlier call. A 409 can have no status.
if [[ $uuid =~ ^[0-9A-Za-z-]+$ && $uuid != - ]] && { [ "$status" = pending ] || { [ $put -ne 0 ] && grep -q 'HTTP 409' <<<"$puterr"; }; }; then
  # The pending merge of a 409 can be for another head.
  [[ $expected == - || $expected == "$sha" ]] || failed "a pending async merge ($uuid) is for the head $expected"
  id=$uuid
  status=pending
  waited=0
  while [ "$status" = pending ]; do
    [ "$waited" -lt "$limit" ] || refuse "the async merge $id of PR #$n is still pending after $limit s: call merge.sh again"
    sleep "$interval"
    waited=$((waited + interval))
    body=$(gh api "$pull/merge-async/$id" 2>"$err") || refuse "cannot read the async merge $id of PR #$n, which can be still pending: $(why)"
    result "$body"
  done
fi
case $status in
  merged) echo "merged PR #$n"; exit 0 ;;
  enqueued) refuse "the async merge put the PR in a merge queue: PR #$n is not merged" ;;
esac
# GitHub can have the merge: a PUT with no HTTP response or with a 5xx, or a pending merge with no uuid to read its
# result. The status failed of the body wins: the merge failed, with the reason of GitHub.
unknown="the result of the async merge of PR #$n is not known: call merge.sh again"
if [ "$status" != failed ] && [ $put -ne 0 ] && { ! grep -q 'HTTP [0-9][0-9][0-9]' <<<"$puterr" || grep -q 'HTTP 5[0-9][0-9]' <<<"$puterr"; }; then refuse "$unknown: $puterr"; fi
if [ "$status" = pending ]; then refuse "$unknown: GitHub gave the status pending with no uuid"; fi
if [ "$message" != - ]; then failed "$message"; fi
if [ $put -ne 0 ]; then failed "$puterr"; fi
failed "GitHub gave the status \"$status\""
