#!/bin/sh
# A stand-in for the supervisor. The first argument marks the test run, so a test counts only its own stubs.
# The stub is pnpm: its child runs in STUB_CWD with "cli.ts supervise" in its command line, as tsx and node
# do. On SIGTERM the stub gives SIGTERM to the child, and the child writes its pid to $1/supervisor-stop and
# exits. With the second argument stubborn, the child ignores SIGTERM, as a supervisor that waits for its ops
# command. It writes its pid to $1/supervisor-stubborn after it sets SIGTERM to ignored, before a SIGTERM comes.
export STUB_DIR="$1"
if [ "$2" = stubborn ]; then
  on_term='trap "" TERM; echo $$ >> "$STUB_DIR/supervisor-stubborn"'
else
  on_term='trap "echo \$\$ >> \"\$STUB_DIR/supervisor-stop\"; exit 0" TERM'
fi
(cd "${STUB_CWD:-.}" && exec sh -c "$on_term; while :; do sleep 0.1; done" cli.ts supervise) &
child=$!
trap 'kill -TERM "$child" 2>/dev/null' TERM
env | grep -E '^(WORKTREE|WORKTREE_RUNNER|MAKE[A-Z_]*|MFLAGS|DATA|ENV_FILE|PRIMARY_ENV_FILE|WATCHTOWER_RUN|RUNNER|SUPERVISOR|RUNNER_CWD|DOCKER|COMPOSE|STOP_TIMEOUT|FOO)=' | sed 's/^/stub env /'
echo "stub supervisor $$ api $WATCHTOWER_API_URL"
echo "stub team ${WATCHTOWER_TEAM:-}"
while kill -0 "$child" 2>/dev/null; do wait "$child"; done
