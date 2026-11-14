#!/bin/sh
# A stand-in for cli.ts drain in make runner and make up. The first argument marks the test run. It writes one line to
# $1/drain-calls: the team, whether the runner of the pid file still runs, and the api. It exits with DRAIN_EXIT, 0 by
# default: 130 is a Ctrl-C of the drain.
if kill -0 "$(cat "$1/runner.pid" 2>/dev/null)" 2>/dev/null; then state=alive; else state=stopped; fi
echo "drain team ${WATCHTOWER_TEAM:-} runner $state api $WATCHTOWER_API_URL" >> "$1/drain-calls"
echo "stub drain"
exit "${DRAIN_EXIT:-0}"
