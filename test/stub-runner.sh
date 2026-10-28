#!/bin/sh
# A stand-in for the runner. The first argument marks the test run, so a test counts only its own stubs.
# With "ignore-term" as the second argument, it does not exit on SIGTERM, and its child does not either.
# It starts a child in a process group of its own, as pnpm does. The child runs in STUB_CWD with
# "cli.ts serve" in its command line, as the node process of the runner does in packages/runner.
if [ "${2:-}" = ignore-term ]; then trap '' TERM; child='trap "" TERM; while :; do sleep 0.1; done'
else trap 'exit 0' TERM; child='while :; do sleep 0.1; done'; fi
(cd "${STUB_CWD:-.}" && exec python3 -c 'import os, sys; os.setpgid(0, 0); os.execvp("sh", ["sh", "-c", sys.argv[1], "cli.ts", "serve"])' "$child") &
env | grep -E '^(WORKTREE|WORKTREE_RUNNER|MAKEFLAGS|MFLAGS|MAKELEVEL|DATA|ENV_FILE)=' | sed 's/^/stub env /'
echo "stub runner $$ api $WATCHTOWER_API_URL"
while :; do sleep 0.1; done
