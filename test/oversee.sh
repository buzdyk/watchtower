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

[ "$fails" -eq 0 ] || { echo "$fails failed"; exit 1; }
