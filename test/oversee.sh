#!/bin/bash
# Checks the header line of the overseer skill (.claude/skills/oversee, ADR 0040): board.sh and wt of api.sh send
# X-Watchtower-Actor: overseer, ONBEHALF=1 adds X-Watchtower-On-Behalf: user, and SKILL.md has no write call that does
# not go through wt.
set -u
cd "$(dirname "$0")/.."
root=$PWD
skill=.claude/skills/oversee
tmp=$(mktemp -d)
pid=
trap '[ -n "$pid" ] && kill "$pid" 2>/dev/null; pkill -P $$ 2>/dev/null; rm -rf "$tmp"' EXIT
fails=0

check() {
  if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi
}

# A fake api: it writes "METHOD PATH actor=<X-Watchtower-Actor> onbehalf=<X-Watchtower-On-Behalf> auth=<authorization>"
# for each request to the file of the first argument, and answers [] or {"items":[]}.
cat >"$tmp/api.mjs" <<'EOF'
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";

const server = createServer((req, res) => {
  const h = req.headers;
  appendFileSync(process.argv[2], `${req.method} ${req.url} actor=${h["x-watchtower-actor"] ?? "-"} onbehalf=${h["x-watchtower-on-behalf"] ?? "-"} auth=${h.authorization ?? "-"}\n`);
  res.setHeader("content-type", "application/json");
  res.end(req.url.startsWith("/extractions") ? '{"items":[]}' : "[]");
});
server.listen(0, "127.0.0.1", () => console.log(server.address().port));
EOF
node "$tmp/api.mjs" "$tmp/log" >"$tmp/port" &
pid=$!
for _ in $(seq 1 50); do [ -s "$tmp/port" ] && break; sleep 0.1; done

# The checkout of the overseer: the skill and an .env with the api and the token.
mkdir -p "$tmp/checkout/.claude/skills"
cp -r "$skill" "$tmp/checkout/.claude/skills/"
printf 'WATCHTOWER_API_URL=http://127.0.0.1:%s\nWATCHTOWER_TOKEN=tok\n' "$(cat "$tmp/port")" >"$tmp/checkout/.env"
cd "$tmp/checkout"

(. "$skill/api.sh" && wt POST /questions/q1/answer '{"optionKey":"a","text":"why"}' >/dev/null && ONBEHALF=1 wt POST /questions/q2/answer '{"optionKey":"a","text":"the pick of the user"}' >/dev/null && wt POST /watches/w1/done >/dev/null)
check "wt sends X-Watchtower-Actor: overseer and the token" \
  'grep -qx "POST /questions/q1/answer actor=overseer onbehalf=- auth=Bearer tok" "$tmp/log" && grep -qx "POST /watches/w1/done actor=overseer onbehalf=- auth=Bearer tok" "$tmp/log"'
check "ONBEHALF=1 wt also sends X-Watchtower-On-Behalf: user" \
  'grep -qx "POST /questions/q2/answer actor=overseer onbehalf=user auth=Bearer tok" "$tmp/log"'

: >"$tmp/log"
"$skill/board.sh" >/dev/null 2>&1 &
board=$!
for _ in $(seq 1 50); do [ "$(grep -c . "$tmp/log")" -ge 4 ] && break; sleep 0.1; done
kill "$board" 2>/dev/null
check "board.sh reads the board" '[ "$(grep -c "^GET " "$tmp/log")" -ge 4 ]'
check "each request of board.sh sends X-Watchtower-Actor: overseer and the token" \
  '! grep -v " actor=overseer onbehalf=- auth=Bearer tok$" "$tmp/log" | grep -q .'
check "board.sh reads only the open questions that wait (the questions of the Questions view)" \
  'grep -q "^GET /questions?status=open&waits=true " "$tmp/log"'
cd "$root"

# A write call in SKILL.md: a POST, PUT, PATCH or DELETE of an api path. Each one goes through wt.
writes=$(grep -noE '`[^`]*\b(POST|PUT|PATCH|DELETE) /[^`]*`' "$skill/SKILL.md")
check "SKILL.md has write calls" '[ -n "$writes" ]'
check "SKILL.md has no write call without the shared header line (wt)" \
  '! echo "$writes" | grep -vE "^[0-9]+:\`(ONBEHALF=1 )?wt (POST|PUT|PATCH|DELETE) /" | grep -q .'
check "SKILL.md has no curl command: each call goes through wt" '! grep -qE "curl +-" "$skill/SKILL.md"'
check "board.sh has no curl without the header line of api.sh" '! grep "curl" "$skill/board.sh" | grep -vq "\"\${OVERSEER\[@\]}\""'

# The cover of the head: the overseer reads the review rounds of the PR live, not the stored merge verdict. The
# merge check skips a watch with an active run and runs once a minute, so the verdict lags a handoff that ends done.
cover=$(grep -E "^The cover of the head" -A6 "$skill/SKILL.md")
check "the cover rule reads the newest review round of the PR live" \
  'echo "$cover" | grep -qF "wt GET '"'"'/reviews?repo=<owner/name>&pr=<n>'"'"'" && echo "$cover" | grep -qF "newest round"'
check "the cover rule compares coversSha with the head of the PR (headRefOid)" \
  'echo "$cover" | grep -qF "coversSha" && echo "$cover" | grep -qF "headRefOid"'
check "the cover rule does not read the cover from mergeVerdict" \
  '! echo "$cover" | grep -qE "mergeVerdict|verdict is null"'
check "the api gives the review rounds newest first" \
  'grep -qF ".orderBy(desc(reviews.createdAt), desc(reviews.seq))" packages/api/src/routes/reviews.ts'

# The merge: each merge names the covered head, so that a push after the read of the cover makes GitHub refuse it.
# The overseer merges only when the watch has no active run (canMerge(ByOverseer) of specs/quint/pr.qnt).
# Each merge goes through merge.sh (WT-1177): GitHub refuses gh pr merge for a PR of a GitHub stack.
merges=$(grep -oE '`[^`]*merge\.sh [^`]*`' "$skill/SKILL.md")
check "SKILL.md has merge commands" '[ -n "$merges" ]'
check "each merge command of SKILL.md goes through merge.sh with <coversSha>" \
  '! echo "$merges" | grep -vxF "\`.claude/skills/oversee/merge.sh N <coversSha>\`" | grep -q .'
check "SKILL.md has no bare gh pr merge" '! grep -qE "gh pr merge" "$skill/SKILL.md"'
check "SKILL.md says that a PR above an open PR of its stack waits for it" \
  'tr "\n" " " <"$skill/SKILL.md" | grep -qF "a PR above an open PR of its stack waits for it"'
check "the merge row merges only when the watch has no active run" \
  'grep -E "^\| A handoff run ends done \|" "$skill/SKILL.md" | grep -qE "the watch has no active run, then merge it"'
check "the merge rule merges only when the watch has no active run, and reads the cover again when the head moved" \
  'tr "\n" " " <"$skill/SKILL.md" | grep -qF "only when the watch has no active run" && tr "\n" " " <"$skill/SKILL.md" | grep -qF "the head moved, a push came after the read: read the cover of the head again"'

# merge.sh against a fake gh with the recorded responses. The fake writes its arguments to $FAKE/log. It answers a
# call with the file of the call in $FAKE, through jq when the call has --jq, as gh does. A file <name>.fail is the
# stderr of a call that fails: gh then prints the body with no jq, and exits with 1. The stderr is what gh prints:
# "gh: HTTP <status>" for a body with no top-level message, and "gh: <message> (HTTP <status>)" for a body with one.
# A fake sleep makes no wait.
mkdir -p "$tmp/bin"
cat >"$tmp/bin/gh" <<'EOF'
#!/bin/bash
echo "$*" >>"$FAKE/log"
reply() {
  if [ -f "$FAKE/$1.fail" ]; then
    [ -f "$FAKE/$1" ] && cat "$FAKE/$1"
    cat "$FAKE/$1.fail" >&2
    exit 1
  fi
  [ -f "$FAKE/$1" ] || { echo "the fake gh has no reply for: $ARGS" >&2; exit 1; }
  if [ -n "$JQ" ]; then /usr/bin/env jq -r "$JQ" "$FAKE/$1"; else cat "$FAKE/$1"; fi
  exit 0
}
ARGS=$*
JQ=
prev=
for arg in "$@"; do [ "$prev" = --jq ] && JQ=$arg; prev=$arg; done
case "$*" in
  "pr merge "*) reply merge ;;
  *"-X PUT"*) reply put ;;
  *"/merge-async/"*)
    polls=$(($(cat "$FAKE/polls" 2>/dev/null || echo 0) + 1))
    echo "$polls" >"$FAKE/polls"
    [ -f "$FAKE/poll.$polls" ] && reply "poll.$polls"
    reply poll ;;
  *"/stacks/"*) reply stacks ;;
  *"/pulls/"*) reply pull ;;
esac
reply none
EOF
printf '#!/bin/bash\necho "sleep $*" >>"$FAKE/log"\n' >"$tmp/bin/sleep"
chmod +x "$tmp/bin/gh" "$tmp/bin/sleep"

sha=cccccccccccccccccccccccccccccccccccccccc
other=dddddddddddddddddddddddddddddddddddddddd
uuid=0b9c2a2e-5a4f-4c57-9d0e-3d1f4a1c7e11
# The stack of buzdyk/asgn-01-pixelforge#9, as GitHub gave it: position 2 of the stack 11, above #8.
stacked='"stack":{"base":{"ref":"main","sha":null},"id":4384901,"number":11,"position":2,"size":2}'
# The responses of the async merge. Only their structure (status, details.uuid, details.expected_head_sha,
# details.message and details.sha) is from the REST docs of GitHub: the message texts are examples.
pending='{"status":"pending","details":{"message":"Merge request is pending.","uuid":"'$uuid'","merge_method":"merge","merge_action":"direct_merge","expected_head_sha":"'$sha'"}}'
merged='{"status":"merged","details":{"message":"Pull Request successfully merged","sha":"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"}}'
failed='{"status":"failed","details":{"message":"Repository rule violations found: 2 of 2 required status checks are expected."}}'
put="api -X PUT repos/{owner}/{repo}/pulls/9/merge-async -f merge_method=merge -f merge_action=direct_merge -f sha=$sha"

# scene HEAD BELOW: a new $FAKE with PR 9 of the stack at the head HEAD, and merged_at of PR 8 below (JSON).
scene() {
  export FAKE="$tmp/fake"
  rm -rf "$FAKE"; mkdir -p "$FAKE"
  echo '{"number":9,"head":{"sha":"'"$1"'"},'"$stacked"'}' >"$FAKE/pull"
  echo '{"number":11,"pull_requests":[{"number":8,"state":"closed","merged_at":'"$2"'},{"number":9,"state":"open","merged_at":null}]}' >"$FAKE/stacks"
}
# merge_sh: runs merge.sh 9 $sha with the fakes. $code is its exit code, and $FAKE/err its stderr.
merge_sh() { PATH="$tmp/bin:$PATH" "$skill/merge.sh" 9 "$sha" >"$FAKE/out" 2>"$FAKE/err"; code=$?; }
calls() { grep -c -- "$1" "$FAKE/log"; }

scene "$sha" null; echo '{"number":9,"head":{"sha":"'$sha'"}}' >"$FAKE/pull"; : >"$FAKE/merge"; merge_sh
check "merge.sh merges a PR in no stack with gh pr merge at <coversSha>, and calls no async merge" \
  '[ "$code" -eq 0 ] && grep -qxF "pr merge 9 --merge --match-head-commit $sha" "$FAKE/log" && [ "$(calls merge-async)" -eq 0 ]'
scene "$sha" null; echo '{"number":9,"head":{"sha":"'$sha'"}}' >"$FAKE/pull"; echo "GraphQL: Head branch was modified. (mergePullRequest)" >"$FAKE/merge.fail"; merge_sh
check "merge.sh gives exit 1 with the reason of gh when gh pr merge fails" '[ "$code" -eq 1 ] && grep -qF "Head branch was modified" "$FAKE/err"'

scene "$sha" '"2026-12-01T08:16:00Z"'; echo "$pending" >"$FAKE/put"; echo "$pending" >"$FAKE/poll.1"; echo "$merged" >"$FAKE/poll"; merge_sh
check "merge.sh merges a PR of a stack through the async merge with <coversSha>, and reads the result until it is not pending" \
  '[ "$code" -eq 0 ] && grep -qxF "$put" "$FAKE/log" && [ "$(calls "merge-async/$uuid")" -eq 2 ] && [ "$(calls "^sleep 2$")" -eq 2 ] && [ "$(calls "pr merge")" -eq 0 ]'
scene "$sha" '"2026-12-01T08:16:00Z"'; echo "$pending" >"$FAKE/put"; echo "gh: HTTP 409" >"$FAKE/put.fail"; echo "$merged" >"$FAKE/poll"; merge_sh
check "merge.sh reads the pending merge of a 409" '[ "$code" -eq 0 ] && [ "$(calls "merge-async/$uuid")" -eq 1 ]'
scene "$sha" '"2026-12-01T08:16:00Z"'; echo '{"details":{"uuid":"'$uuid'","expected_head_sha":"'$sha'"}}' >"$FAKE/put"; echo "gh: HTTP 409" >"$FAKE/put.fail"; echo "$merged" >"$FAKE/poll"; merge_sh
check "merge.sh reads the pending merge of a 409 with no status" '[ "$code" -eq 0 ] && [ "$(calls "merge-async/$uuid")" -eq 1 ]'
scene "$sha" '"2026-12-01T08:16:00Z"'; echo "$merged" >"$FAKE/put"; merge_sh
check "merge.sh gives exit 0 for a PUT that gives merged" '[ "$code" -eq 0 ] && [ "$(calls "merge-async/")" -eq 0 ]'

scene "$sha" null; merge_sh
check "merge.sh refuses a PR above a PR of its stack that is not merged, and sends no PUT" \
  '[ "$code" -eq 1 ] && grep -qF "PR #9 is in a stack above PR #8, which is not merged: the async merge also merges each open PR below" "$FAKE/err" && [ "$(calls PUT)" -eq 0 ] && [ "$(calls "pr merge")" -eq 0 ]'
scene "$sha" null; echo "gh: HTTP 502" >"$FAKE/pull.fail"; merge_sh
check "merge.sh refuses with no merge call when the read of the stack fails" \
  '[ "$code" -eq 1 ] && grep -qF "cannot read the stack of PR #9: gh: HTTP 502" "$FAKE/err" && [ "$(calls "PUT\|pr merge")" -eq 0 ]'
scene "$sha" null; echo '{"number":9,"stack":{"id":4384901}}' >"$FAKE/pull"; merge_sh
check "merge.sh refuses with no merge call when the shape of the stack is not known" \
  '[ "$code" -eq 1 ] && grep -qF "this shape is not known" "$FAKE/err" && [ "$(calls "PUT\|pr merge")" -eq 0 ]'

scene "$sha" '"2026-12-01T08:16:00Z"'; echo "$pending" >"$FAKE/put"; echo "$failed" >"$FAKE/poll"; merge_sh
check "merge.sh gives the reason of GitHub for a failed async merge at the same head" \
  '[ "$code" -eq 1 ] && grep -qF "the async merge of PR #9 failed: Repository rule violations found: 2 of 2 required status checks are expected." "$FAKE/err"'
scene "$other" '"2026-12-01T08:16:00Z"'; echo "$failed" >"$FAKE/put"; echo "gh: HTTP 400" >"$FAKE/put.fail"; merge_sh
check "merge.sh says that the head moved when the async merge fails and the head is not <coversSha>" \
  '[ "$code" -eq 1 ] && grep -qF "the head moved: the head of PR #9 is $other, not $sha" "$FAKE/err"'
scene "$sha" '"2026-12-01T08:16:00Z"'; echo "$failed" >"$FAKE/put"; echo "gh: HTTP 400" >"$FAKE/put.fail"; merge_sh
check "merge.sh gives the reason of GitHub for a PUT that gives 400 with failed, for which gh prints HTTP 400 with no parentheses" \
  '[ "$code" -eq 1 ] && grep -qF "the async merge of PR #9 failed: Repository rule violations found" "$FAKE/err" && ! grep -qF "is not known" "$FAKE/err"'
scene "$sha" '"2026-12-01T08:16:00Z"'; echo "$pending" >"$FAKE/put"; echo '{"status":"enqueued","details":{"message":"Pull Request added to the merge queue"}}' >"$FAKE/poll"; merge_sh
check "merge.sh refuses a PR that the async merge put in a merge queue" \
  '[ "$code" -eq 1 ] && grep -qF "the async merge put the PR in a merge queue" "$FAKE/err"'
scene "$sha" '"2026-12-01T08:16:00Z"'; echo "$pending" >"$FAKE/put"; echo "$pending" >"$FAKE/poll"; merge_sh
check "merge.sh stops with still pending at the time limit" \
  '[ "$code" -eq 1 ] && grep -qF "the async merge $uuid of PR #9 is still pending after 60 s" "$FAKE/err" && [ "$(calls "merge-async/$uuid")" -eq 30 ]'
for head in "$sha" "$other"; do
  scene "$head" '"2026-12-01T08:16:00Z"'; echo "${pending//$sha/$other}" >"$FAKE/put"; echo "gh: HTTP 409" >"$FAKE/put.fail"; merge_sh
  [ "$head" = "$sha" ] && want="the async merge of PR #9 failed: a pending async merge ($uuid) is for the head $other" || want="the head moved: the head of PR #9 is $other, not $sha"
  check "merge.sh reads no result of the pending merge of a 409 for another head, with the PR at the head ${head:0:7}" \
    '[ "$code" -eq 1 ] && grep -qF "$want" "$FAKE/err" && [ "$(calls "merge-async/$uuid")" -eq 0 ]'
done
scene "$sha" '"2026-12-01T08:16:00Z"'; echo "$pending" >"$FAKE/put"; echo "gh: HTTP 502" >"$FAKE/poll.fail"; merge_sh
check "merge.sh says that the merge can be still pending when the read of the result fails" \
  '[ "$code" -eq 1 ] && grep -qF "cannot read the async merge $uuid of PR #9, which can be still pending: gh: HTTP 502" "$FAKE/err"'
scene "$sha" '"2026-12-01T08:16:00Z"'; echo '{"message":"Not Found","status":"404"}' >"$FAKE/stacks"; echo "gh: Not Found (HTTP 404)" >"$FAKE/stacks.fail"; merge_sh
check "merge.sh refuses with no merge call when the read of the PRs of the stack fails" \
  '[ "$code" -eq 1 ] && grep -qF "cannot read the stack 11 of PR #9: gh: Not Found (HTTP 404)" "$FAKE/err" && [ "$(calls "PUT\|pr merge")" -eq 0 ]'
scene "$sha" null; echo '{"number":11,"pull_requests":[{"number":9,"state":"open","merged_at":null}]}' >"$FAKE/stacks"; merge_sh
check "merge.sh refuses with no merge call when the PR is not at its position in the stack" \
  '[ "$code" -eq 1 ] && grep -qF "with PR #9 at position 2: this shape is not known" "$FAKE/err" && [ "$(calls "PUT\|pr merge")" -eq 0 ]'
scene "$sha" null; echo '{"number":11,"pull_requests":[{"number":8,"state":"closed"},{"number":9,"state":"open","merged_at":null}]}' >"$FAKE/stacks"; merge_sh
check "merge.sh refuses with no merge call when a PR of the stack has no merged_at" \
  '[ "$code" -eq 1 ] && grep -qF "this shape is not known" "$FAKE/err" && [ "$(calls "PUT\|pr merge")" -eq 0 ]'
scene "$sha" '"2026-12-01T08:16:00Z"'; echo '{"status":"enqueued","details":{"message":"Pull Request added to the merge queue"}}' >"$FAKE/put"; merge_sh
check "merge.sh refuses a PR that the PUT put in a merge queue, and reads no result" \
  '[ "$code" -eq 1 ] && grep -qF "the async merge put the PR in a merge queue" "$FAKE/err" && [ "$(calls "merge-async/")" -eq 0 ]'
# GitHub can have the merge: merge.sh does not say that it failed, and does not read the head.
scene "$sha" '"2026-12-01T08:16:00Z"'; echo "timed out" >"$FAKE/put.fail"; merge_sh
check "merge.sh says that the result is not known for a PUT with no HTTP response" \
  '[ "$code" -eq 1 ] && grep -qF "the result of the async merge of PR #9 is not known: call merge.sh again: timed out" "$FAKE/err" && [ "$(calls "head.sha")" -eq 0 ]'
scene "$sha" '"2026-12-01T08:16:00Z"'; echo "<html>502 Bad Gateway</html>" >"$FAKE/put"; echo "gh: HTTP 502" >"$FAKE/put.fail"; merge_sh
check "merge.sh says that the result is not known for a PUT that gives a 5xx" \
  '[ "$code" -eq 1 ] && grep -qF "the result of the async merge of PR #9 is not known: call merge.sh again: gh: HTTP 502" "$FAKE/err" && [ "$(calls "head.sha")" -eq 0 ]'
# The status failed of the body wins over a stderr with no HTTP status, as in the runner.
scene "$sha" '"2026-12-01T08:16:00Z"'; echo "$failed" >"$FAKE/put"; echo "gh: exit" >"$FAKE/put.fail"; merge_sh
check "merge.sh gives the reason of GitHub for a PUT that gives failed, for which gh prints no HTTP status" \
  '[ "$code" -eq 1 ] && grep -qF "the async merge of PR #9 failed: Repository rule violations found" "$FAKE/err" && ! grep -qF "is not known" "$FAKE/err"'
scene "$sha" '"2026-12-01T08:16:00Z"'; echo '{"status":"pending","details":{}}' >"$FAKE/put"; merge_sh
check "merge.sh says that the result is not known for a pending merge with no uuid" \
  '[ "$code" -eq 1 ] && grep -qF "the result of the async merge of PR #9 is not known: call merge.sh again: GitHub gave the status pending with no uuid" "$FAKE/err" && [ "$(calls "head.sha")" -eq 0 ]'
check "the runner gives the same reason as merge.sh for a PR below that is not merged" \
  'grep -qF "which is not merged: the async merge also merges each open PR below" packages/runner/src/merge-async.ts'

# A hand back (ADR 0039): the overseer reads Run.handedBack from GET /watches/:id. Each row that starts a handoff
# excludes a PR with a hand back, and the handoff-ended row does not merge it.
check "the hand back rule reads handedBack from GET /watches/:id" \
  'tr "\n" " " <"$skill/SKILL.md" | grep -qE "A hand back: in \`wt GET /watches/:id\`, the last handoff run of the PR in \`runs\` has \`handedBack: true\`, and no dev run ended done after it"'
starts=$(grep -E "^\| " "$skill/SKILL.md" | grep -E "[Ss]tart (one|a handoff|the handoff)|or a handoff when")
check "SKILL.md has rows that start a handoff" '[ "$(echo "$starts" | grep -c .)" -ge 5 ]'
check "each row that starts a handoff excludes a PR with a hand back" \
  '! echo "$starts" | grep -vE "(has no|has a) hand back \(see below\)" | grep -q .'
check "the handoff-ended row does not merge after a hand back" \
  'grep -E "^\| A handoff run ends done \| The PR has a hand back \(see below\): do not merge, and start no handoff\." "$skill/SKILL.md" | grep -q .'

# Each reason text that SKILL.md quotes is in the source that writes it: the merge rule or the merge check.
check "SKILL.md never merges a test PR of the release checks" \
  'grep -qE "^Never merge a test PR of the release checks \(ADR 0027\)" "$skill/SKILL.md"'
# The test PR: the overseer reads the head branch of the PR live (ADR 0027), not only the merge verdict, which can be
# null right after a handoff ends done. The branch is the one that the runner owns: RELEASE_TEST_BRANCH of the contract.
testpr=$(grep -E "^Never merge a test PR of" -A7 "$skill/SKILL.md" | tr "\n" " ")
check "the test PR rule reads the head branch of the PR (gh pr view N --json headRefName) and names the branch of the contract" \
  'echo "$testpr" | grep -qF "\`gh pr view N --json headRefName\`" && echo "$testpr" | grep -qF "Do not merge a PR whose \`headRefName\` is \`watchtower/release-checks\`" && grep -qF "export const RELEASE_TEST_BRANCH = \"watchtower/release-checks\";" packages/contract/src/settings.ts'
for reason in "pushed after review" "on the branch watchtower/release-checks" "is a test PR of the release checks, on the branch watchtower/release-checks: the runner does not merge it (ADR 0027)"; do
  check "SKILL.md quotes the reason \"$reason\", and the source writes it" \
    'tr "\n" " " <"$skill/SKILL.md" | grep -qF "\"$reason" && cat packages/contract/src/merge.ts packages/runner/src/merge-check.ts | grep -qF "$reason"'
done

# Questions (WT-1122): the overseer never blocks its session on a question to the user, and it escalates with the
# route of the api.
questions=$(sed -n "/^## 3. Questions/,/^## 4/p" "$skill/SKILL.md" | tr "\n" " ")
check "the questions section says that the overseer never blocks its session on a question" \
  'echo "$questions" | grep -qF "Never block your session on a question to the user."'
check "the questions section escalates with POST /questions/:id/escalate, and the api has the route" \
  'echo "$questions" | grep -qF "\`wt POST /questions/:id/escalate '"'"'{\"reason\":" && grep -qF ".post(\"/:id/escalate\"" packages/api/src/routes/questions.ts'
check "the questions section reads only the open questions of the overseer that wait" \
  'echo "$questions" | grep -qF "\`wt GET '"'"'/questions?status=open&owner=overseer&waits=true'"'"'\`"'
check "board.sh shows the owner of each question" 'grep -qF "q.get(\"owner\"" "$skill/board.sh"'

[ "$fails" -eq 0 ] || { echo "$fails failed"; exit 1; }
