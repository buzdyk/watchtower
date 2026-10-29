#!/bin/sh
# A stand-in for the supervisor. The first argument marks the test run, so a test counts only its own stubs.
# The stub is pnpm: its child runs in STUB_CWD with "cli.ts supervise" in its command line, as tsx and node
# do. On SIGTERM the stub gives SIGTERM to the child, and the child writes its pid to $1/supervisor-stop and
# exits.
export STUB_DIR="$1"
(cd "${STUB_CWD:-.}" && exec sh -c 'trap "echo \$\$ >> \"\$STUB_DIR/supervisor-stop\"; exit 0" TERM; while :; do sleep 0.1; done' cli.ts supervise) &
child=$!
trap 'kill -TERM "$child" 2>/dev/null' TERM
env | grep -E '^(WORKTREE|WORKTREE_RUNNER|MAKEFLAGS|MFLAGS|MAKELEVEL|DATA|ENV_FILE|PRIMARY_ENV_FILE|WATCHTOWER_RUN|RUNNER|SUPERVISOR|RUNNER_CWD|DOCKER|COMPOSE|STOP_TIMEOUT|FOO)=' | sed 's/^/stub env /'
echo "stub supervisor $$ api $WATCHTOWER_API_URL"
while kill -0 "$child" 2>/dev/null; do wait "$child"; done
