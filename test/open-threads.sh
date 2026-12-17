#!/bin/bash
# Checks bundles/starter/scripts/open-threads with a stub gh: the query that it sends, the open threads of two pages
# as text and as JSON with the ID of each thread, a PR with no open thread, the bad arguments and a failed gh.
set -u
cd "$(dirname "$0")/.."
command -v jq >/dev/null || { echo "test/open-threads.sh: jq is missing: install jq" >&2; exit 1; }
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
fails=0
script=$PWD/bundles/starter/scripts/open-threads

check() {
  if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi
}

# The stub gh: writes each argument on its own line to $GH_ARGS, prints the file $GH_PAGES and exits $GH_RC.
mkdir "$tmp/bin"
cat >"$tmp/bin/gh" <<'STUB'
#!/bin/bash
printf '%s\n' "$@" >"$GH_ARGS"
cat "$GH_PAGES"
exit "${GH_RC:-0}"
STUB
chmod +x "$tmp/bin/gh"
export PATH="$tmp/bin:$PATH" GH_ARGS="$tmp/args" GH_PAGES="$tmp/pages"

# page THREAD... prints one page of the answer of gh with the threads.
page() {
  local IFS=,
  echo "{\"data\":{\"repository\":{\"pullRequest\":{\"reviewThreads\":{\"pageInfo\":{\"hasNextPage\":false,\"endCursor\":null},\"nodes\":[$*]}}}}}"
}
# thread ID RESOLVED OUTDATED LINE BODY prints a thread on src/a.ts with one comment of alice and one of a deleted user.
thread() {
  jq -cn --arg id "$1" --argjson resolved "$2" --argjson outdated "$3" --argjson line "$4" --arg body "$5" '{
    id: $id, isResolved: $resolved, isOutdated: $outdated, path: "src/a.ts", line: $line, originalLine: 7,
    comments: { nodes: [
      { author: { login: "alice" }, body: $body, url: "https://example.test/c1" },
      { author: null, body: "Same here.", url: "https://example.test/c2" } ] } }'
}

# Two pages: an open thread and a resolved thread, then an open outdated thread with no line and two lines of text.
{
  page "$(thread PRRT_one false false 12 "Check the empty list.")" "$(thread PRRT_done true false 3 "Done.")"
  page "$(thread PRRT_two false true null $'First line.\nSecond line.')"
} >"$GH_PAGES"

json=$("$script" 12 --json); rc=$?
check "--json exits 0 and gives the ID of each open thread of each page, and no resolved thread" \
  '[ "$rc" = 0 ] && [ "$(jq -c "map(.id)" <<<"$json")" = "[\"PRRT_one\",\"PRRT_two\"]" ]'
check "--json gives the path, the line, the outdated flag and the comments of a thread" \
  '[ "$(jq -c ".[0] | [.path, .line, .outdated, .comments[0].author, .comments[0].body, .comments[0].url]" <<<"$json")" = "[\"src/a.ts\",12,false,\"alice\",\"Check the empty list.\",\"https://example.test/c1\"]" ]'
check "--json gives the first line of an outdated thread, and ghost for a deleted author" \
  '[ "$(jq -c ".[1] | [.line, .outdated, .comments[1].author]" <<<"$json")" = "[7,true,\"ghost\"]" ]'
check "the query goes to gh api graphql with each page, the repo of the directory and the PR number" \
  'grep -qx graphql "$GH_ARGS" && grep -qx -- --paginate "$GH_ARGS" && grep -qx "owner={owner}" "$GH_ARGS" &&
   grep -qx "name={repo}" "$GH_ARGS" && grep -qx "pr=12" "$GH_ARGS" && grep -q "reviewThreads(first: 50, after: \$endCursor)" "$GH_ARGS"'
check "the flag can come before the PR number" '[ "$("$script" --json 12)" = "$json" ]'

text=$("$script" 12); rc=$?
check "the text has the count, and the ID and the place of each open thread" \
  '[ "$rc" = 0 ] && grep -qx "PR #12: 2 open review threads" <<<"$text" && grep -qx "PRRT_one  src/a.ts:12" <<<"$text" &&
   grep -qx "PRRT_two  src/a.ts:7  (outdated)" <<<"$text" && ! grep -q PRRT_done <<<"$text"'
check "the text has each comment with its author, and the next lines of a comment under it" \
  'grep -qx "  @alice: Check the empty list." <<<"$text" && grep -qx "  @ghost: Same here." <<<"$text" &&
   grep -qx "  @alice: First line." <<<"$text" && grep -qx "    Second line." <<<"$text"'

page "$(thread PRRT_done true false 3 "Done.")" >"$GH_PAGES"
check "a PR with no open thread exits 0, with a line of text or an empty array" \
  '[ "$("$script" 12)" = "PR #12 has no open review thread." ] && [ "$("$script" 12 --json | jq -c .)" = "[]" ]'

rm -f "$GH_ARGS"
for args in "" "--json" "abc" "0" "12 13" "12 --all"; do
  check "open-threads $args exits 2 with the usage, and does not call gh" \
    'err=$("$script" $args 2>&1 >/dev/null); [ "$?" = 2 ] && [ "$err" = "usage: open-threads <pr> [--json]" ] && [ ! -e "$GH_ARGS" ]'
done

check "a failed gh exits 1 with a line that names the PR, and prints no thread" \
  'out=$(GH_RC=1 "$script" 12 --json 2>"$tmp/err"); [ "$?" = 1 ] && [ -z "$out" ] && grep -q "PR #12" "$tmp/err"'
echo '{"data":{"repository":{"pullRequest":null}}}' >"$GH_PAGES"
check "an answer with no PR exits 1 with a line that names the PR" \
  'out=$("$script" 99 2>"$tmp/err"); [ "$?" = 1 ] && [ -z "$out" ] && grep -q "PR #99" "$tmp/err"'

[ "$fails" = 0 ] || { echo "$fails failed"; exit 1; }
echo "all passed"
