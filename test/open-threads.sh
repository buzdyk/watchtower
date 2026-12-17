#!/bin/bash
# Checks bundles/starter/scripts/open-threads with a stub gh: the query that it sends, the open threads of two pages
# as text and as JSON with the ID of each thread, a thread with more comments than the answer has, the count line of
# a PR with one open thread, a PR with no open thread, the bad arguments, a failed gh, and an answer of gh that is
# empty, has no PR or is not JSON.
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
# thread ID RESOLVED OUTDATED LINE BODY [TOTAL] prints a thread on src/a.ts with one comment of alice and one of a
# deleted user. TOTAL is the count of all the comments of the thread, 2 when it is not given.
thread() {
  jq -cn --arg id "$1" --argjson resolved "$2" --argjson outdated "$3" --argjson line "$4" --arg body "$5" --argjson total "${6:-2}" '{
    id: $id, isResolved: $resolved, isOutdated: $outdated, path: "src/a.ts", line: $line, originalLine: 7,
    comments: { totalCount: $total, nodes: [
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
check "--json gives more false for a thread that has all its comments" '[ "$(jq -c "map(.more)" <<<"$json")" = "[false,false]" ]'
check "the query goes to gh api graphql with each page, the repo of the directory and the PR number" \
  'grep -qx graphql "$GH_ARGS" && grep -qx -- --paginate "$GH_ARGS" && grep -qx "owner={owner}" "$GH_ARGS" &&
   grep -qx "name={repo}" "$GH_ARGS" && grep -qx "pr=12" "$GH_ARGS" && grep -q "reviewThreads(first: 50, after: \$endCursor)" "$GH_ARGS" &&
   grep -q "comments(first: 100) { *totalCount" <(tr "\n" " " <"$GH_ARGS")'
check "the flag can come before the PR number" '[ "$("$script" --json 12)" = "$json" ]'

text=$("$script" 12); rc=$?
check "the text has the count, and the ID and the place of each open thread" \
  '[ "$rc" = 0 ] && grep -qx "PR #12: 2 open review threads" <<<"$text" && grep -qx "PRRT_one  src/a.ts:12" <<<"$text" &&
   grep -qx "PRRT_two  src/a.ts:7  (outdated)" <<<"$text" && ! grep -q PRRT_done <<<"$text"'
check "the text has each comment with its author, and the next lines of a comment under it" \
  'grep -qx "  @alice: Check the empty list." <<<"$text" && grep -qx "  @ghost: Same here." <<<"$text" &&
   grep -qx "  @alice: First line." <<<"$text" && grep -qx "    Second line." <<<"$text"'

check "the text has no mark of more comments for a thread that has all its comments" '! grep -q "more comments" <<<"$text"'

# A thread with 101 comments, of which the answer has two.
page "$(thread PRRT_long false false 12 "Check the empty list." 101)" "$(thread PRRT_one false false 12 "Done?")" >"$GH_PAGES"
check "--json gives more true only for the thread with more comments than the answer has" \
  '[ "$("$script" 12 --json | jq -c "map([.id, .more])")" = "[[\"PRRT_long\",true],[\"PRRT_one\",false]]" ]'
check "the text has the mark of more comments one time, after the comments of that thread" \
  'text=$("$script" 12); [ "$(grep -c "more comments" <<<"$text")" = 1 ] &&
   [ "$(grep -A3 "^PRRT_long" <<<"$text" | tail -n 1)" = "  (more comments: these are only the oldest 2)" ]'

page "$(thread PRRT_one false false 12 "Check the empty list.")" "$(thread PRRT_done true false 3 "Done.")" >"$GH_PAGES"
check "the text of a PR with one open thread has the count line with the word thread, not threads" \
  '[ "$("$script" 12 | head -n 1)" = "PR #12: 1 open review thread" ]'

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
check "an answer with no PR does not say that jq could not read it" '! grep -q "could not read" "$tmp/err"'
: >"$GH_PAGES"
check "an empty answer of gh with exit 0 exits 1 with a line that names the PR, and prints no thread" \
  'out=$("$script" 12 2>"$tmp/err"); [ "$?" = 1 ] && [ -z "$out" ] && grep -qx "open-threads: the answer of gh is empty for PR #12" "$tmp/err" &&
   out=$("$script" 12 --json 2>/dev/null); [ "$?" = 1 ] && [ -z "$out" ]'
echo 'not JSON <html>' >"$GH_PAGES"
check "an answer that is not JSON exits 1 with the error of jq and a line that names the PR" \
  'out=$("$script" 12 --json 2>"$tmp/err"); [ "$?" = 1 ] && [ -z "$out" ] && grep -q "parse error" "$tmp/err" &&
   grep -qx "open-threads: could not read the answer of gh for PR #12" "$tmp/err"'
echo '{"data":{"repository":{"pullRequest":{"reviewThreads":null}}}}' >"$GH_PAGES"
check "an answer that is JSON but not of the query exits 1 with the same line" \
  'out=$("$script" 12 2>"$tmp/err"); [ "$?" = 1 ] && [ -z "$out" ] && grep -qx "open-threads: could not read the answer of gh for PR #12" "$tmp/err"'

[ "$fails" = 0 ] || { echo "$fails failed"; exit 1; }
echo "all passed"
