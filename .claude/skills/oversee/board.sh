#!/bin/bash
# The board of the overseer: open watches with their runs, open questions, open asks and unsettled extractions.
# It prints one line for each item every 30 s, and after the first pass only the lines that are new. Run it in a
# Monitor, from the root of the checkout.
set -a; . ./.env 2>/dev/null; set +a
A=${WATCHTOWER_API_URL:-http://localhost:8100}; H="Authorization: Bearer $WATCHTOWER_TOKEN"
prev=""; first=1
while true; do
  cur=$( {
    curl -s -m 10 -H "$H" "$A/watches?open=true" | python3 -c '
import json,sys
for w in json.load(sys.stdin):
  if not w.get("doneAt"): print(w["id"])' 2>/dev/null | while read id; do
      curl -s -m 10 -H "$H" "$A/watches/$id" | python3 -c '
import json,sys; w=json.load(sys.stdin); v=w.get("mergeVerdict")
verdict="null" if not v else v.get("decision","?")+"@"+(v.get("headSha") or "")[:8]
print("watch", w["issue"], "pr="+str(w.get("prUrl")), "verdict="+verdict, "merged="+str(bool(w.get("prMergedAt"))), "done="+str(bool(w.get("doneAt"))))
for r in w.get("runs",[]): print("run", w["issue"], r["id"][:8], r["kind"], r["status"], w.get("issueStatus"))' 2>/dev/null
    done
    curl -s -m 10 -H "$H" "$A/questions?status=open" | python3 -c '
import json,sys
for q in json.load(sys.stdin): print("question", q["issue"], q["id"][:8], q["question"][:90])' 2>/dev/null
    curl -s -m 10 -H "$H" "$A/asks" | python3 -c '
import json,sys
for a in json.load(sys.stdin):
  if a["status"]=="open": print("ask", a["id"][:8], a["title"][:90])' 2>/dev/null
    curl -s -m 10 -H "$H" "$A/extractions" | python3 -c '
import json,sys
for e in json.load(sys.stdin)["items"]:
  if e["status"] not in ("filed","fixed","dropped"): print("extraction", e["id"][:8], e["status"], e["title"][:90])' 2>/dev/null
  } | sort )
  [ -n "$cur" ] && [ -z "$first" ] && comm -13 <(echo "$prev") <(echo "$cur")
  [ -n "$cur" ] && first="" && prev=$cur
  sleep 30
done
