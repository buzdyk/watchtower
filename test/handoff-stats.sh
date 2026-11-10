#!/bin/bash
# Checks scripts/handoff-stats against a fixture api: the window, the rows for each shape and the row with no shape,
# the counts from the activity of each run, and the misses (answer runs after a handoff, extractions after the merge).
set -u
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
pid=
trap '[ -n "$pid" ] && kill "$pid" 2>/dev/null; rm -rf "$tmp"' EXIT
fails=0

check() {
  if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi
}

# The fixture api: GET routes only, each from the fixtures below. It prints its port, then serves.
cat >"$tmp/api.mjs" <<'EOF'
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";

const at = (day, hour, minute = 0) => new Date(Date.UTC(2026, 10, day, hour, minute)).toISOString();
const run = (id, watchId, kind, createdAt, more = {}) =>
  ({ id, watchId, kind, status: "done", createdAt, claimedAt: createdAt, handoffShape: null, sdkSessionId: "s", ...more });
// One shape for each pair of values, each with reasons that the pick of ADR 0031 can give.
const jev = (pOutput, pLight) => ({ model: "jev-latest@1.14.0", pOutput, pLight });
const shapes = {
  "output/light": { proof: "output", proofReason: "jev", review: "light", reviewReason: "jev", ...jev(0.9, 0.9) },
  "shots/full": { proof: "shots", proofReason: "user", review: "full", reviewReason: "user", model: null, pOutput: null, pLight: null },
  "shots/light": { proof: "shots", proofReason: "jev-unsure", review: "light", reviewReason: "jev", ...jev(0.5, 0.9) },
  "output/full": { proof: "output", proofReason: "jev", review: "full", reviewReason: "hold-path", ...jev(0.9, 0.9) },
};
const shape = (proof, review) => shapes[`${proof}/${review}`];
const act = (kind, time, agent = null) => ({ kind, at: time, agent });

// w1: two handoffs with shapes, an answer run after each, and a merged PR. Between h1 and its answer run, a failed
//     handoff that the runner did not claim, and a failed handoff with no shape whose agent did not start. After the
//     answer run of h2, a failed answer run whose agent did not start.
// w2: a handoff from before the window, an answer after it, then a handoff from an api with no handoffShape field,
//     and a queued handoff. The PR is not merged.
// w3: a handoff with 1000 activities, the limit of the list.
// w4: a handoff with no activity, as a run older than the retention of the activity.
// w5: a handoff with a tool and a stop at the same time, then a wait. Then a new PR, and an answer run on it.
// w6: a handoff with a gap of 10 h and no stop before it. Then a new PR that merged, and an extraction after the merge.
// w7: a running handoff, before the pick of its shape.
// w8: a handoff with a gap of 2 h that starts before the end of the release of PR #386, then a gap of 10 h that starts
//     at that end.
// w9: a handoff after the merge of PR #386, with a gap of 1 h, then a gap of 2 h that starts at the end of r4. Then a
// wait of 5 h after a stop, and a gap of exactly 4 h.
const { handoffShape: _, ...noField } = run("h3", "w2", "handoff", at(5, 10));
const runs = [
  run("h1", "w1", "handoff", at(3, 10), { handoffShape: shape("output", "light") }),
  run("h8", "w1", "handoff", at(3, 12), { status: "failed", claimedAt: null }),
  run("h12", "w1", "handoff", at(3, 13), { status: "failed", sdkSessionId: null }),
  run("a1", "w1", "answer", at(3, 14)),
  run("h2", "w1", "handoff", at(4, 10), { handoffShape: shape("shots", "full") }),
  run("a2", "w1", "answer", at(4, 14)),
  run("a5", "w1", "answer", at(4, 16), { status: "failed", sdkSessionId: null }),
  run("h5", "w2", "handoff", at(1, 10)),
  run("a3", "w2", "answer", at(2, 10)),
  noField,
  run("h4", "w2", "handoff", at(6, 10), { status: "queued", claimedAt: null }),
  run("h6", "w3", "handoff", at(5, 10)),
  run("i1", "w3", "implementation", at(5, 9)),
  run("h11", "w4", "handoff", at(5, 10), { handoffShape: shape("output", "light") }),
  run("h7", "w5", "handoff", at(5, 10), { handoffShape: shape("shots", "light") }),
  run("h10", "w7", "handoff", at(5, 10), { status: "running" }),
  run("h9", "w6", "handoff", at(5, 10), { handoffShape: shape("output", "full") }),
  run("a4", "w5", "answer", at(5, 18)),
  run("h12", "w8", "handoff", at(5, 19)),
  run("h13", "w9", "handoff", at(11, 0)),
];
const watches = {
  w1: { id: "w1", prOpenedAt: at(2, 0), prMergedAt: at(5, 0) },
  w2: { id: "w2", prOpenedAt: null, prMergedAt: null },
  w3: { id: "w3", prOpenedAt: null, prMergedAt: null },
  w4: { id: "w4", prOpenedAt: null, prMergedAt: null },
  w5: { id: "w5", prOpenedAt: at(5, 16), prMergedAt: null },
  w6: { id: "w6", prOpenedAt: at(5, 21), prMergedAt: at(6, 0) },
  w7: { id: "w7", prOpenedAt: null, prMergedAt: null },
  w8: { id: "w8", prOpenedAt: null, prMergedAt: null },
  w9: { id: "w9", prOpenedAt: null, prMergedAt: null },
};
// The activities of each run in the order that the api stored them, the seq order. The api does not send the seq.
const activity = {
  // 1 h, then a stop and a wait of 4 h, then 30 min: 1.5 h. 1 subagent, 3 tools.
  h1: [
    act("tool", at(3, 10)),
    act("subagent-start", at(3, 10, 10), { id: "s1", type: "general" }),
    act("tool", at(3, 10, 30), { id: "s1", type: "general" }),
    act("subagent-stop", at(3, 10, 40), { id: "s1", type: "general" }),
    act("stop", at(3, 11)),
    act("tool", at(3, 15)),
    act("stop", at(3, 15, 30)),
  ],
  // 2 h, in gaps of 30 min. 2 subagents, 2 tools.
  h2: [
    act("subagent-start", at(4, 10), { id: "s2", type: "general" }),
    act("subagent-start", at(4, 10, 30), { id: "s3", type: "general" }),
    act("tool", at(4, 11)),
    act("tool", at(4, 11, 30)),
    act("subagent-stop", at(4, 12), { id: "s2", type: "general" }),
  ],
  // 21 min. 1 tool.
  h3: [act("tool", at(5, 10)), act("stop", at(5, 10, 21))],
  // 30 min, the stop at 10:30 comes after the tool at 10:30, a wait of 4 h, then 30 min: 1 h.
  h7: [
    act("tool", at(5, 10)),
    act("tool", at(5, 10, 30)),
    act("stop", at(5, 10, 30)),
    act("tool", at(5, 14, 30)),
    act("stop", at(5, 15)),
  ],
  // 20 min, a gap of 10 h with no stop that counts as 30 min, then 20 min: 70 min.
  h9: [
    act("tool", at(5, 10)),
    act("tool", at(5, 10, 20)),
    act("tool", at(5, 20, 20)),
    act("stop", at(5, 20, 40)),
  ],
  h10: [act("tool", at(5, 10)), act("tool", at(5, 10, 10))],
  // A gap of 2 h that starts before 21:00, the end of r2: 30 min. A gap of 10 h that starts at 21:00: 10 h. Then 30 min
  // to the stop: 11 h. With no release of PR #386, or with r4 as the release of PR #386: 1.5 h.
  h12: [act("tool", at(5, 19)), act("tool", at(5, 21)), act("tool", at(6, 7)), act("stop", at(6, 7, 30))],
  // A gap of 1 h, a gap of 2 h that starts at 01:00 on day 11, the end of r4, then 20 min to the stop. Then a wait of
  // 5 h after the stop, which does not count, and a gap of 4 h to the next stop. The note on a long gap names neither
  // gap. After r2: 7 h 20 min. With r4 as the release of PR #386: 30 min, 2 h, 20 min and 4 h, 6 h 50 min. With no
  // release of PR #386: 1 h 50 min.
  h13: [
    act("tool", at(11, 0)), act("tool", at(11, 1)), act("tool", at(11, 3)), act("stop", at(11, 3, 20)),
    act("tool", at(11, 8, 20)), act("stop", at(11, 12, 20)),
  ],
  // 1000 tools, one each minute: 999 min.
  h6: Array.from({ length: 1000 }, (_, i) => act("tool", at(5, 10, i))),
};
const extractions = {
  // Before the merge: no miss. After the merge: a miss.
  w1: [
    { id: "e1", createdAt: at(4, 20) },
    { id: "e2", createdAt: at(6, 10) },
  ],
  // After the merge of the new PR of w6: not a miss of h9, which is on the PR before it.
  w6: [{ id: "e4", createdAt: at(6, 10) }],
};
// The failed release checks of w1: e3 is on the check watch, e2 is the same extraction as above.
const checks = { w1: [{ extractionId: "e3" }, { extractionId: "e2" }, { extractionId: null }] };
const byId = { e3: { id: "e3", createdAt: at(7, 10) } };
// Newest first, as the api. PR #386 is in a failed release and in the done release r2 after it, which ends at 21:00
// on day 5. r2 starts before the merge of PR #386 in the script, 2026-11-10T07:15:57Z. r5 starts at that merge, and
// r4 starts after it. With the second argument no-release, the api has no release. With no-prs, each release lists no
// PR, as when the supervisor could not read the PR list: then the script takes r4, not r5.
const pr = (number) => ({ number, title: `PR ${number}`, url: `https://github.com/o/watchtower/pull/${number}`, issue: null });
const release = (id, status, startedAt, finishedAt, prs) =>
  ({ id, status, startedAt, finishedAt, prs: process.argv[3] === "no-prs" ? [] : prs });
const releases = process.argv[3] === "no-release" ? [] : [
  release("r4", "done", at(11, 0, 30), at(11, 1), [pr(391)]),
  release("r5", "done", "2026-11-10T07:15:57.000Z", at(10, 8), [pr(388)]),
  release("r3", "done", at(5, 23), at(6, 0), [pr(390)]),
  release("r2", "done", at(5, 20), at(5, 21), [pr(385), pr(386)]),
  release("r1", "failed", at(5, 14), at(5, 15), [pr(385), pr(386)]),
  release("r0", "done", at(1, 0), at(1, 1), [pr(379)]),
];

const routes = [
  [/^\/runs$/, () => [...runs].reverse()],
  [/^\/releases$/, () => releases],
  // As the api: the newest 1000 first, by at, then by seq.
  [/^\/runs\/([^/]+)\/activity\?limit=1000$/, ([id]) => (activity[id] ?? [])
    .map((a, seq) => ({ a, seq }))
    .sort((x, y) => Date.parse(y.a.at) - Date.parse(x.a.at) || y.seq - x.seq)
    .slice(0, 1000)
    .map(({ a }) => a)],
  [/^\/watches\/([^/]+)$/, ([id]) => ({ ...watches[id], runs: runs.filter((r) => r.watchId === id) })],
  [/^\/watches\/([^/]+)\/extractions$/, ([id]) => extractions[id] ?? []],
  [/^\/watches\/([^/]+)\/checks$/, ([id]) => checks[id] ?? []],
  [/^\/extractions\/([^/]+)$/, ([id]) => byId[id]],
];
const server = createServer((req, res) => {
  for (const [pattern, handler] of routes) {
    const match = pattern.exec(req.url);
    if (match) {
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify(handler(match.slice(1))));
    }
  }
  res.statusCode = 404;
  res.end("{}");
});
// The shapes of the fixture go to the file of the first argument: a check parses them with the contract.
writeFileSync(process.argv[2], JSON.stringify(runs.filter((r) => r.handoffShape).map((r) => [r.id, r.handoffShape])));
server.listen(0, "127.0.0.1", () => console.log(server.address().port));
EOF
# serve [ARG] starts the fixture api with ARG, and points WATCHTOWER_API_URL at it.
serve() {
  [ -n "$pid" ] && kill "$pid" 2>/dev/null
  rm -f "$tmp/port"
  node "$tmp/api.mjs" "$tmp/shapes.json" "${1:-}" >"$tmp/port" &
  pid=$!
  for _ in $(seq 1 50); do [ -s "$tmp/port" ] && break; sleep 0.1; done
  export WATCHTOWER_API_URL="http://127.0.0.1:$(cat "$tmp/port")"
}
serve
unset WATCHTOWER_TOKEN

# The contract is TypeScript: node strips the types. It runs in packages/contract to find zod.
bad=$(cd packages/contract && node --experimental-strip-types --no-warnings --input-type=module -e '
  const { HandoffShape } = await import(`${process.cwd()}/src/schemas.ts`);
  const shapes = JSON.parse(await (await import("node:fs/promises")).readFile(process.argv[1], "utf8"));
  console.log(shapes.filter(([, s]) => !HandoffShape.safeParse(s).success).map(([id]) => id).join(" ") || "none");
' "$tmp/shapes.json" 2>&1)
check "each shape of the fixture is a HandoffShape of the contract" '[ "$bad" = none ]'

out=$(scripts/handoff-stats --since 2026-11-03 2>&1)
rc=$?
echo "$out"
# row SHAPE prints the columns of the row of the shape, with one space between them.
row() { echo "$out" | awk -v s="$1" '$1 == s { $1 = $1; print }'; }
# shapes prints the first column of the table, the line of the column names first, up to the first empty line.
shapes() { echo "$out" | awk 'NR >= 3 { if (NF == 0) exit; printf "%s ", $1 }'; }

check "the script exits 0" '[ $rc -eq 0 ]'
check "the header names the start of the window" '[[ $out == *"handoff runs since 2026-11-03T00:00:00.000Z"* ]]'
check "output/light: 2 handoffs, 1.5 h, 1 subagent, 3 tools from the one with activity, 1 answer run, 0 merged, no extraction" \
  '[ "$(row output/light)" = "output/light 2 1.50 1.0 3.0 1 0 0" ]'
check "merged counts only the last handoff before the merge, which gets the extraction misses" \
  '[ "$(row output/light | cut -d" " -f7)" = 0 ] && [ "$(row shots/full | cut -d" " -f7)" = 1 ]'
check "an answer run after a handoff that the runner did not claim counts on the claimed handoff before it" \
  '[ "$(row output/light | cut -d" " -f6)" = 1 ]'
check "a run with no activity gets a note" '[[ $out == *"1 run(s) with no activity"*"not in hours/h, subagents/h and tools/h"*h11* ]]'
check "shots/full: 1 handoff, 2 h, 2 subagents, 2 tools, 1 answer run, 1 merged, 2 extractions after the merge" \
  '[ "$(row shots/full)" = "shots/full 1 2.00 2.0 2.0 1 1 2" ]'
check "none: the run with no shape field, the run at the limit, h12 and h13, not the queued run, the running run or the run before the window" \
  '[ "$(row none)" = "none 4 8.83 0.0 252.0 0 0 0" ]'
check "a gap that starts at or after the end of the release of PR #386 counts in full, a gap before it as 30 min at most" \
  '[ "$(row none | cut -d" " -f3)" = 8.83 ]'
check "the note names the end of the first done release that lists PR #386, not of a newer done release" \
  '[[ $out == *"A gap that starts before 2026-11-05T21:00:00.000Z, the end of the release of PR #386, counts as 30 min at most."* ]]'
check "shots/light: a stop at the time of the tool before it ends the turn, so the wait of 4 h does not count" \
  '[ "$(row shots/light)" = "shots/light 1 1.00 0.0 3.0 0 0 0" ]'
check "output/full: a gap of 10 h with no stop before it, before the release of PR #386, counts as 30 min" \
  '[ "$(row output/full)" = "output/full 1 1.17 0.0 3.0 0 0 0" ]'
check "an answer run on a new PR of the watch is not a miss of the handoff on the PR before it" \
  '[ "$(row shots/light | cut -d" " -f6)" = 0 ]'
check "the merge of a new PR of the watch gives no merged and no extraction to the handoff on the PR before it" \
  '[ "$(row output/full | cut -d" " -f7-8)" = "0 0" ]'
check "a handoff whose agent did not start is not in a row, and the answer run after it counts on the handoff before it" \
  '[ "$(row none | cut -d" " -f2)" = 2 ] && [ "$(row output/light | cut -d" " -f6)" = 1 ]'
check "an answer run whose agent did not start is not a miss" '[ "$(row shots/full | cut -d" " -f6)" = 1 ]'
check "a handoff whose agent did not start gets a note" \
  '[[ $out == *"1 handoff run(s) in the window failed before their agent started: not counted."* ]]'
check "a handoff that has not ended gets a note" '[[ $out == *"1 handoff run(s) in the window have not ended: not counted."* ]]'
check "the row with no shape comes first" '[ "$(echo "$out" | sed -n 4p | cut -d" " -f1)" = none ]'
check "the shape rows come after it in name order" \
  '[ "$(shapes)" = "shape none output/full output/light shots/full shots/light " ]'
check "a run at the activity limit gets a note" '[[ $out == *"1 run(s) at the limit of 1000 activities"*h6* ]]'
# longgaps prints the run ids of the note on a long gap after the end of the release of PR #386.
longgaps() { echo "$out" | sed -n 's/^[0-9]* run(s) with a gap of more than 4 h with no stop before it, .*of their row\. //p'; }
check "a gap of more than 4 h after the end of the release of PR #386 with no stop before it gets a note that names the run" \
  '[[ $out == *"1 run(s) with a gap of more than 4 h with no stop before it, after the end of the release of PR #386:"* ]] && [ "$(longgaps)" = h12 ]'
check "the note on a long gap does not name a run with only short gaps, a long gap before the release of PR #386, a gap of exactly 4 h or a wait after a stop" \
  '[[ " $(longgaps) " != *" h9 "* ]] && [[ " $(longgaps) " != *" h13 "* ]] && [[ " $(longgaps) " != *" h7 "* ]]'

serve no-release
out=$(scripts/handoff-stats --since 2026-11-03 2>&1)
check "with no done release of PR #386, each gap counts as 30 min at most" \
  '[ "$(row none | cut -d" " -f3)" = 5.08 ] && [ "$(row output/full | cut -d" " -f3)" = 1.17 ]'
check "with no done release of PR #386, a note says so" \
  '[[ $out == *"No done release lists PR #386 or started after its merge at 2026-11-10T07:15:57.000Z: each gap counts as 30 min at most."* ]]'
check "with no done release of PR #386, no gap gets the note on a long gap" '[[ $out != *"with a gap of more than"* ]]'

serve no-prs
out=$(scripts/handoff-stats --since 2026-11-03 2>&1)
check "with no PR list, the first done release that started after the merge of PR #386, not at it, is its release: a gap from its end counts in full" \
  '[ "$(row none | cut -d" " -f3)" = 6.33 ]'
check "with no PR list, the note names the end of the first done release that started after the merge of PR #386" \
  '[[ $out == *"A gap that starts before 2026-11-11T01:00:00.000Z, the end of the release of PR #386, counts as 30 min at most."* ]]'
serve

out=$(scripts/handoff-stats --since 2026-12-01 2>&1)
check "an empty window still prints the row with no shape" '[ "$(row none)" = "none 0 - - - 0 0 0" ]'
check "an empty window gives no shape rows" '[ "$(shapes)" = "shape none " ]'

out=$(scripts/handoff-stats --since nope 2>&1)
rc=$?
check "a date that does not parse is a usage error, exit 2" '[ $rc -eq 2 ] && [[ $out == *"--since needs a date"* ]]'

out=$(scripts/handoff-stats --since 2026-02-30 2>&1)
rc=$?
check "a day that the month does not have is a usage error, exit 2" '[ $rc -eq 2 ] && [[ $out == *"--since needs a date"* ]]'

out=$(scripts/handoff-stats --since 2026-11-03T24:00Z 2>&1)
rc=$?
check "an hour of 24 is a usage error, exit 2" '[ $rc -eq 2 ] && [[ $out == *"--since needs a date"* ]]'

out=$(scripts/handoff-stats --since 2026-11-03T10:60Z 2>&1)
rc=$?
check "a minute of 60 is a usage error, exit 2" '[ $rc -eq 2 ] && [[ $out == *"--since needs a date"* ]]'

out=$(TZ=Asia/Makassar scripts/handoff-stats --since 2026-11-03T00:00 2>&1)
rc=$?
check "a time with no offset is a usage error, exit 2" '[ $rc -eq 2 ] && [[ $out == *"--since needs a date"* ]]'

out=$(TZ=Asia/Makassar scripts/handoff-stats --since 2026-11-03T08:00+08:00 2>&1)
check "a time with an offset gives the time in UTC" '[[ $out == *"handoff runs since 2026-11-03T00:00:00.000Z"* ]]'

out=$(TZ=Asia/Makassar scripts/handoff-stats --since 2026-11-03 2>&1)
check "a date is the start of the day in UTC" '[[ $out == *"handoff runs since 2026-11-03T00:00:00.000Z"* ]]'

out=$(WATCHTOWER_API_URL=http://127.0.0.1:1 scripts/handoff-stats 2>&1)
rc=$?
check "an api that does not answer is exit 1" '[ $rc -eq 1 ] && [[ $out == *"does not answer"* ]]'

[ "$fails" -eq 0 ] || { echo "$fails failed"; exit 1; }
