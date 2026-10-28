#!/bin/sh
# A stand-in for the runner. The first argument marks the test run, so a test counts only its own stubs.
# With "ignore-term" as the second argument, it does not exit on SIGTERM.
# It starts a child in a process group of its own, as pnpm does.
if [ "${2:-}" = ignore-term ]; then trap '' TERM; else trap 'exit 0' TERM; fi
python3 -c 'import os; os.setpgid(0, 0); os.execvp("sleep", ["sleep", "300"])' &
env | grep -E '^(WORKTREE|WORKTREE_RUNNER|MAKEFLAGS|MFLAGS|MAKELEVEL|DATA|ENV_FILE)=' | sed 's/^/stub env /'
# This line comes after the trap: test/make.sh waits for it as the ready marker.
echo "stub runner $$ api $WATCHTOWER_API_URL"
while :; do sleep 0.1; done
