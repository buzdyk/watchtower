#!/bin/bash
# Checks scripts/interventions against a fake api and a fake Linear: the kind of each feed event of the user, the
# dropped replies, the comments on the issue and on its parent, the bad comments, the events of a chat, with no issue
# or of another team, the window, and the output. One case for each row of the Contract table of the issue.
set -u
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
pid=
trap '[ -n "$pid" ] && kill "$pid" 2>/dev/null; rm -rf "$tmp"' EXIT
fails=0

check() {
  if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi
}

# The fake api and the fake Linear on one port: GET routes of the api, and POST /graphql. It writes each request
# that has a wrong token to the file of the first argument, prints its port, then serves.
cat >"$tmp/api.mjs" <<'EOF'
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";

const at = (day, hour) => new Date(Date.UTC(2026, 10, day, hour)).toISOString();
const watch = (id, issue, more = {}) =>
  ({ id, issue, team: issue.split("-")[0], createdAt: at(1, 0), doneAt: null, prUrl: `https://github.com/o/r/pull/${id.slice(1)}`, ...more });
// w1, w2: watches of WT with the same parent. w3: a watch of XX. w4: a watch of WT done before the window. w5: a
// watch with no PR. w6: a watch whose issue Linear does not have.
const watches = [
  watch("w1", "WT-1"),
  watch("w2", "WT-2", { doneAt: at(9, 0) }),
  watch("w3", "XX-3"),
  watch("w4", "WT-4", { doneAt: at(2, 0) }),
  watch("w5", "WT-5", { prUrl: null }),
  watch("w6", "WT-6"),
];
const event = (id, kind, time, more = {}) => ({
  id, at: time, actor: "user", via: null, kind, watchId: "w1", chatId: null, watchTitle: "t", issue: "WT-1", text: `${kind} text`,
  detail: null, prUrl: null, waiting: false, ...more,
});
const fix = (title, id) => `Fix the extraction "${title}" here (extraction ID: ${id}).`;
// Newest first, as the api gives them.
const events = [
  event("watch:w2-done", "watch-done", at(9, 0), { watchId: "w2", issue: "WT-2", text: "Mark done." }),
  event("message:m3-message", "message", at(8, 0), { text: "Wrote: Stop, do it the other way." }),
  // e2: the fixed event only. e1: the Fix here message and the fixed event, one row.
  event("extraction:e2-fixed", "extraction-fixed", at(7, 30), { text: "Fixed here: two" }),
  event("extraction:e1-fixed", "extraction-fixed", at(7, 0), { text: "Fixed here: one" }),
  event("message:m2-message", "message", at(6, 20), { text: `Wrote: ${fix('one "quoted"', "e1")}` }),
  event("run:r1-failed", "run-failed", at(6, 0), { text: "Dev run failed.", detail: "Stopped by the user." }),
  // The issue left its team: Watch Tower stopped the run and ended the watch, so no row.
  event("run:r3-failed", "run-failed", at(5, 45), { actor: "watchtower", text: "Dev run failed.", detail: "The issue left the team of the watch." }),
  event("watch:w1-done", "watch-done", at(5, 46), { actor: "watchtower", text: "Closed: the issue left its team." }),
  // The same stop from an api before the migration of done_reason: the actor user, and still no row.
  event("run:r4-failed", "run-failed", at(5, 40), { text: "Scoping run failed.", detail: "The issue left the team of the watch." }),
  event("extraction:e3-dropped", "extraction-dropped", at(5, 30), { text: "Dropped: three" }),
  // A Drop closed a watch: a close of Watch Tower, which the api does not give in the feed of the user. The script
  // skips it too, so only the Drop gives a row. On w5: w1 already has the watch-done of the end of its issue.
  event("watch:w5-done", "watch-done", at(5, 30), { actor: "watchtower", watchId: "w5", issue: "WT-5", text: "Closed with no work left." }),
  event("extraction:e4-filed", "extraction-filed", at(5, 0), { text: "Filed WT-9: four" }),
  // The overseer answered: the api does not give it in the feed of the user, and the script skips it too. On behalf of
  // the user: the actor user, with the via overseer.
  event("question:q5-answered", "question-answered", at(4, 10), { actor: "overseer", via: "overseer", text: "Answered: by the overseer" }),
  event("question:q4-answered", "question-answered", at(4, 5), { via: "overseer", text: "Answered: on behalf" }),
  event("question:q1-answered", "question-answered", at(4, 0), { text: "Answered: which?\nthe second line", prUrl: "https://github.com/o/r/pull/77" }),
  // No row: a chat, no issue, another team, an event of the user that is not an intervention, an agent event.
  event("chat:c1-closed", "chat-closed", at(4, 0), { watchId: null, chatId: "c1", issue: null }),
  event("message:m4-message", "message", at(3, 30), { watchId: null, chatId: "c1", issue: null, text: "Wrote: in a chat" }),
  event("message:m5-message", "message", at(3, 20), { watchId: "w9", issue: null, text: "Wrote: no issue" }),
  event("message:m6-message", "message", at(3, 10), { watchId: "w3", issue: "XX-3", text: "Wrote: other team" }),
  event("watch:w1-started", "watch-started", at(3, 5)),
  event("run:r2-done", "run-done", at(3, 4), { actor: "agent" }),
  // Before the window (2026-11-03).
  event("message:m1-message", "message", at(2, 0), { text: "Wrote: too old" }),
  event("question:q0-answered", "question-answered", at(1, 0), { text: "Answered: q0" }),
];
const PAGE = Number(process.argv[3] || 3);
const round = (id, watchId, createdAt, replies) => ({
  id, watchId, runId: "r", repo: "o/r", pr: 1, headSha: "a".repeat(40), pushSha: "b".repeat(40), status: "draft", error: null,
  createdAt, replies: replies.map(([label, dropped], i) => ({
    id: `${id}-${i}`, roundId: id, threadId: `PRRT_${id}${i}`, pr: 1, path: label ? "src/a.ts" : null, label, triage: "fix",
    body: "b", resolve: false, dropped, postedAt: null,
  })),
});
const rounds = {
  w1: [round("rr1", "w1", at(6, 45), [["B1", true], ["N2", false], [null, true]])],
  w2: [round("rr2", "w2", at(2, 0), [["B1", true]])],
  w4: [round("rr4", "w4", at(1, 0), [["B1", true]])],
};
const comment = (body, createdAt) => ({ body, createdAt, url: `https://linear.app/c/${createdAt}` });
const issues = {
  "WT-1": { parent: "WT-100", comments: [
    comment("Some words.\nIntervention: fixed · a user commit on the PR · https://github.com/o/r/pull/1", at(5, 15)),
    comment("Intervention: rejected · too old · https://x", at(2, 0)),
    comment("Intervention: Overrode · closed the PR · with no merge · https://github.com/o/r/pull/1", at(8, 30)),
    comment("Intervention: guessed · a bad kind · https://x", at(8, 40)),
    comment("Intervention: fixed · no link", at(8, 41)),
  ] },
  "WT-2": { parent: "WT-100", comments: [] },
  "WT-5": { parent: null, comments: [] },
  "WT-100": { parent: "WT-1000", comments: [comment("Intervention: scoped · an epic answer · https://x/epic", at(4, 30))] },
  "WT-1000": { parent: null, comments: [comment("Intervention: scoped · the parent of a parent · https://x", at(4, 31))] },
  "XX-3": { parent: null, comments: [comment("Intervention: scoped · other team · https://x", at(4, 32))] },
  "WT-4": { parent: null, comments: [comment("Intervention: scoped · a done watch · https://x", at(4, 33))] },
};

const bad = (what) => appendFileSync(process.argv[2], `${what}\n`);
const send = (res, body) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(body)); };
const server = createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  if (req.method === "POST" && url.pathname === "/graphql") {
    if (req.headers.authorization !== "lin_api_test") bad(`linear ${req.headers.authorization}`);
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const { variables } = JSON.parse(raw);
      const issue = issues[variables.id];
      // Linear answers an issue that it does not have with an error.
      if (!issue) {
        res.statusCode = 400;
        return send(res, { data: null, errors: [{ message: "Entity not found: Issue", path: ["issue"], extensions: {
          type: "invalid input", code: "INPUT_ERROR", statusCode: 400, userError: true,
          userPresentableMessage: "Could not find referenced Issue.",
        } }] });
      }
      // Two comments in each page.
      const from = variables.after ? Number(variables.after) : 0;
      const more = from + 2 < issue.comments.length;
      send(res, { data: { issue: {
        identifier: variables.id, parent: issue.parent ? { identifier: issue.parent } : null,
        comments: { nodes: issue.comments.slice(from, from + 2), pageInfo: { hasNextPage: more, endCursor: more ? String(from + 2) : null } },
      } } });
    });
    return;
  }
  if (req.headers.authorization !== "Bearer wt-test") bad(`api ${req.url}`);
  if (url.pathname === "/watches") return send(res, watches);
  if (url.pathname === "/feed") {
    if (url.searchParams.get("actor") !== "user") bad(`feed actor ${url.searchParams.get("actor")}`);
    const from = Number(url.searchParams.get("before") ?? 0);
    return send(res, { events: events.slice(from, from + PAGE), next: from + PAGE < events.length ? String(from + PAGE) : null });
  }
  const m = /^\/watches\/([^/]+)\/reply-rounds$/.exec(url.pathname);
  if (m) {
    if (m[1] === "w5") bad("reply-rounds of a watch with no PR");
    return send(res, rounds[m[1]] ?? []);
  }
  res.statusCode = 404;
  send(res, { error: "not found" });
});
server.listen(0, "127.0.0.1", () => console.log(server.address().port));
EOF

# serve [PAGE] starts the fake with PAGE events in a page of the feed (default 3), and points the script at it.
serve() {
  [ -n "$pid" ] && kill "$pid" 2>/dev/null
  rm -f "$tmp/port"
  node "$tmp/api.mjs" "$tmp/bad" "${1:-3}" >"$tmp/port" &
  pid=$!
  for _ in $(seq 1 50); do [ -s "$tmp/port" ] && break; sleep 0.1; done
  export WATCHTOWER_API_URL="http://127.0.0.1:$(cat "$tmp/port")"
  export LINEAR_API_URL="$WATCHTOWER_API_URL/graphql"
}
export WATCHTOWER_TOKEN=wt-test LINEAR_TOKEN=lin_api_test
serve

scripts/interventions --team WT --since 2026-11-03 >"$tmp/out" 2>"$tmp/err"
rc=$?
out=$(cat "$tmp/out")
err=$(cat "$tmp/err")
echo "$out"
echo "$err"
# rows prints "kind source issue link" for each row of the log, oldest first.
rows() { echo "$out" | awk 'NR >= 4 { if (NF == 0) exit; print $2, $4, $3, $5 }'; }
# count PATTERN: the rows that match the extended regex PATTERN.
count() { rows | grep -cE "$1"; }
# total KIND: the count of KIND in the totals under the rows.
total() { echo "$out" | awk -v k="$1" 'NF == 0 { f++ } f == 2 && $1 == k { print $2 }'; }
pr1=https://github.com/o/r/pull/1

check "the script exits 0" '[ $rc -eq 0 ]'
check "the header names the team and the start of the window" '[[ $out == *"interventions of WT since 2026-11-03T00:00:00.000Z"* ]]'
check "the requests carry WATCHTOWER_TOKEN to the api and LINEAR_TOKEN to Linear, and read the feed of the user" '[ ! -s "$tmp/bad" ]'
check "question-answered is scoped, with the PR of the event" '[ "$(count "^scoped feed:question-answered WT-1 https://github.com/o/r/pull/77$")" = 1 ]'
check "an answer of the overseer gives no row" '[[ $out != *"by the overseer"* ]]'
check "an answer of the overseer on behalf of the user is scoped, with via the overseer in the what" \
  '[ "$(count "^scoped feed:question-answered WT-1 $pr1$")" = 1 ] && [[ $out == *"Answered: on behalf (via the overseer)"* ]]'
check "a write of the user with no via has no via in the what" '[[ $out != *"which? the second line (via"* ]]'
check "extraction-filed is scoped, with the PR of the watch" '[ "$(count "^scoped feed:extraction-filed WT-1 $pr1$")" = 1 ]'
check "a Fix here message and the extraction-fixed of the same extraction give one fixed row, from the message" \
  '[ "$(count "^fixed feed:message WT-1 ")" = 1 ] && [[ $out != *"Fixed here: one"* ]]'
check "an extraction-fixed with no Fix here message gives a fixed row" \
  '[ "$(count "^fixed feed:extraction-fixed WT-1 ")" = 1 ] && [[ $out == *"Fixed here: two"* ]]'
check "extraction-dropped is rejected" '[ "$(count "^rejected feed:extraction-dropped WT-1 $pr1$")" = 1 ]'
check "the watch-done of watchtower after a Drop (a close with no work left) gives no row" \
  '[ "$(count "^rejected feed:extraction-dropped ")" = 1 ] && [ "$(count "feed:watch-done WT-5 ")" = 0 ] && [[ $out != *"Closed with no work left."* ]]'
check "run-failed of the user (a stopped run) is overrode" '[ "$(count "^overrode feed:run-failed WT-1 $pr1$")" = 1 ]'
check "the run-failed and the watch-done of Watch Tower when the issue left its team give no row" \
  '[[ $out != *"Closed: the issue left its team."* ]] && [ "$(count "^overrode feed:watch-done WT-1 ")" = 0 ]'
check "a run-failed of the user with the detail of an issue that left its team (an older api) gives no row" \
  '[[ $out != *"Scoping run failed."* ]] && [ "$(count "^overrode feed:run-failed ")" = 1 ]'
check "watch-done of the user (Mark done) is overrode" '[ "$(count "^overrode feed:watch-done WT-2 https://github.com/o/r/pull/2$")" = 1 ]'
check "a message that is not a Fix here message is overrode" \
  '[ "$(count "^overrode feed:message WT-1 $pr1$")" = 1 ] && [[ $out == *"Stop, do it the other way."* ]]'
check "each dropped reply of a round in the window is rejected, not a reply that is not dropped" \
  '[ "$(count "^rejected reply-round WT-1 $pr1$")" = 2 ] && [[ $out == *"Dropped the reply B1 on src/a.ts"* ]] && [[ $out != *"reply N2"* ]]'
check "a round before the window, or of a watch done before the window, gives no row" '[ "$(count "reply-round WT-[24]")" = 0 ]'
check "a comment line on the issue of a watch gives a row of its kind, also after other words" \
  '[ "$(count "^fixed linear WT-1 $pr1$")" = 1 ] && [[ $out == *"a user commit on the PR"* ]]'
check "a comment on a later page counts, its kind in any case, and the parts between the kind and the link are the what" \
  '[ "$(count "^overrode linear WT-1 $pr1$")" = 1 ] && [[ $out == *"closed the PR · with no merge"* ]]'
check "a comment on the parent of the issue gives a row, once for two watches with the same parent" \
  '[ "$(count "^scoped linear WT-100 https://x/epic$")" = 1 ]'
check "a comment on the parent of a parent, on an issue of another team, on a done watch or before the window gives no row" \
  '[[ $out != *"parent of a parent"* ]] && [[ $out != *"other team"* ]] && [[ $out != *"a done watch"* ]] && [[ $out != *"too old"* ]]'
check "an unknown kind gives no row and a warning on stderr" '[[ $out != *"a bad kind"* ]] && [[ $err == *"unknown kind \"guessed\""* ]]'
check "fewer than 3 parts gives no row and a warning on stderr" \
  '[[ $out != *"no link"* ]] && [[ $err == *"fewer than 3 parts: Intervention: fixed · no link"* ]]'
check "an event of a chat, with no issue, or of another team gives no row" \
  '[[ $out != *"in a chat"* ]] && [[ $out != *"no issue"* ]] && [[ $out != *"other team"* ]] && [[ $out != *"chat-closed"* ]]'
check "another event of the user, or an event of an agent, gives no row" '[[ $out != *"watch-started"* ]] && [[ $out != *"run-done"* ]]'
check "an event before --since gives no row" '[[ $out != *"too old"* ]] && [[ $out != *"q0"* ]]'
# times prints the first column of the rows.
times() { echo "$out" | awk 'NR >= 4 { if (NF == 0) exit; print $1 }'; }
check "an issue that Linear does not have gives a warning on stderr" '[[ $err == *"Linear has no issue WT-6"* ]]'
check "a what of two lines goes on one line" '[[ $out == *"Answered: which? the second line"* ]]'
check "the rows are oldest first" '[ "$(times)" = "$(times | sort)" ]'
check "14 rows" '[ "$(rows | wc -l)" = 14 ]'
check "a total for each kind, and the sum" \
  '[ "$(total scoped)" = 4 ] && [ "$(total fixed)" = 3 ] && [ "$(total overrode)" = 4 ] && [ "$(total rejected)" = 3 ] && [ "$(total total)" = 14 ]'

json=$(scripts/interventions --team WT --since 2026-11-03 --json 2>/dev/null)
ok=$(node -e '
  const { rows, totals } = JSON.parse(process.argv[1]);
  const keys = rows.every((r) => Object.keys(r).join() === "at,kind,source,issue,what,link");
  const sorted = rows.every((r, i) => i === 0 || r.at >= rows[i - 1].at);
  const sum = Object.values(totals).reduce((a, b) => a + b, 0);
  console.log(keys && sorted && rows.length === 14 && Object.keys(totals).join() === "scoped,fixed,overrode,rejected" && sum === 14);
' "$json")
check "--json prints { rows, totals }: the fields of each row, oldest first, and the totals" '[ "$ok" = true ]'

serve 200
out=$(scripts/interventions --team WT --since 2026-11-03 2>/dev/null)
check "the same rows with the feed on one page" '[ "$(rows | wc -l)" = 14 ]'
out=$(scripts/interventions --team WT --since 2026-11-06T21:00Z 2>/dev/null)
check "a time with Z starts the window, and the extraction-fixed after it gives the row of e1" \
  '[ "$(total total)" = 7 ] && [[ $out == *"Fixed here: one"* ]]'
out=$(scripts/interventions --team XX --since 2026-11-03 2>/dev/null)
check "--team XX gives the rows of XX only" '[ "$(total total)" = 2 ] && [[ $out == *"other team"* ]] && [[ $out != *WT-* ]]'

out=$(scripts/interventions --since 2026-11-03 2>&1)
rc=$?
check "no --team is a usage error, exit 2" '[ $rc -eq 2 ] && [[ $out == *"--team is necessary"* ]]'
out=$(scripts/interventions --team wt 2>&1)
rc=$?
check "a team that is not a key is a usage error, exit 2" '[ $rc -eq 2 ] && [[ $out == *"--team needs a team key"* ]]'
out=$(scripts/interventions --team WT --since 2026-02-30 2>&1)
rc=$?
check "a day that the month does not have is a usage error, exit 2" '[ $rc -eq 2 ] && [[ $out == *"--since needs a date"* ]]'
out=$(LINEAR_TOKEN= scripts/interventions --team WT 2>&1)
rc=$?
check "no LINEAR_TOKEN is a usage error, exit 2" '[ $rc -eq 2 ] && [[ $out == *"LINEAR_TOKEN is necessary"* ]]'
out=$(WATCHTOWER_API_URL=http://127.0.0.1:1 scripts/interventions --team WT 2>&1)
rc=$?
check "an api that does not answer is exit 1" '[ $rc -eq 1 ] && [[ $out == *"does not answer"* ]]'

[ "$fails" -eq 0 ] || { echo "$fails failed"; exit 1; }
