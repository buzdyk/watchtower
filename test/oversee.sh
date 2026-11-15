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
merges=$(grep -oE 'gh pr merge [^`]*' "$skill/SKILL.md")
check "SKILL.md has merge commands" '[ -n "$merges" ]'
check "each merge command of SKILL.md carries --match-head-commit <coversSha>" \
  '! echo "$merges" | grep -vF -- "--match-head-commit <coversSha>" | grep -q .'
check "the merge row merges only when the watch has no active run" \
  'grep -E "^\| A handoff run ends done \|" "$skill/SKILL.md" | grep -qE "the watch has no active run, then merge it"'
check "the merge rule merges only when the watch has no active run, and reads the cover again when the head moved" \
  'tr "\n" " " <"$skill/SKILL.md" | grep -qF "only when the watch has no active run" && tr "\n" " " <"$skill/SKILL.md" | grep -qF "the head moved, a push came after the read: read the cover of the head again"'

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
check "SKILL.md never merges the test PR of release_test_pr" \
  'grep -qE "^Never merge the test PR of \`release_test_pr\`" "$skill/SKILL.md"'
# The test PR: the overseer reads release_test_pr live from the runner settings of the team (ADR 0036), not only from
# the merge verdict, which can be null right after a handoff ends done. The route and the key are in the api and the
# contract, and wt reads the route.
testpr=$(grep -E "^Never merge the test PR of" -A6 "$skill/SKILL.md" | tr "\n" " ")
check "the test PR rule reads releaseTestPr from the settings route of the team (wt GET /teams/WT/settings)" \
  'echo "$testpr" | grep -qF "\`wt GET /teams/WT/settings\`" && echo "$testpr" | grep -qF "\`settings.releaseTestPr\`" && echo "$testpr" | grep -qF "Do not merge a PR of the team with that number"'
check "the api serves GET /teams/:team/settings with settings.releaseTestPr" \
  'grep -qF "app.route(\"/teams\", settingsRoutes(db))" packages/api/src/app.ts && grep -qF ".get(\"/:team/settings\"," packages/api/src/routes/settings.ts && grep -qF "settings: StoredTeamSettings," packages/contract/src/settings.ts && grep -qE "^  releaseTestPr: z\.number\(\)" packages/contract/src/settings.ts'
: >"$tmp/log"
(cd "$tmp/checkout" && . "$skill/api.sh" && wt GET /teams/WT/settings >/dev/null)
check "wt reads the settings of the team with the header line of the overseer" \
  'grep -qx "GET /teams/WT/settings actor=overseer onbehalf=- auth=Bearer tok" "$tmp/log"'
for reason in "pushed after review" "of release_test_pr" "is the test PR of release_test_pr: the runner does not merge it (ADR 0027)"; do
  check "SKILL.md quotes the reason \"$reason\", and the source writes it" \
    'tr "\n" " " <"$skill/SKILL.md" | grep -qF "\"$reason" && cat packages/contract/src/merge.ts packages/runner/src/merge-check.ts | grep -qF "$reason"'
done

[ "$fails" -eq 0 ] || { echo "$fails failed"; exit 1; }
