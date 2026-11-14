# The api of the overseer, for board.sh and for each call of SKILL.md: source it from the root of the checkout.
# The overseer uses the token of the user, so each request carries the one header line OVERSEER: the api then
# records the write as of the overseer (ADR 0040). The marker records who acted. It is not a lock.
set -a; . ./.env 2>/dev/null; set +a
A=${WATCHTOWER_API_URL:-http://localhost:8100}
OVERSEER=(-H "Authorization: Bearer $WATCHTOWER_TOKEN" -H "X-Watchtower-Actor: overseer")

# wt METHOD PATH [JSON]: a request to the api with the headers of the overseer. With ONBEHALF=1, also
# X-Watchtower-On-Behalf: user: the user gave the pick in chat, and the overseer only sends it.
wt() {
  local headers=("${OVERSEER[@]}")
  [ "${ONBEHALF:-}" = 1 ] && headers+=(-H "X-Watchtower-On-Behalf: user")
  if [ $# -ge 3 ]; then
    curl -sS -m 30 -X "$1" "${headers[@]}" -H "content-type: application/json" --data "$3" "$A$2"
  else
    curl -sS -m 30 -X "$1" "${headers[@]}" "$A$2"
  fi
}
