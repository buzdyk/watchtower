#!/bin/sh
# A stand-in for the supervisor. The first argument marks the test run, so a test counts only its own stubs.
# The stub is pnpm: its child runs in STUB_CWD with "cli.ts supervise" in its command line, as tsx and node
# do. On SIGTERM the stub gives SIGTERM to the child, and the child writes its pid to $1/supervisor-stop and
# exits. With the second argument stubborn, the child ignores SIGTERM, as a supervisor that waits for its ops
# command. It writes its pid to $1/supervisor-stubborn after it sets SIGTERM to ignored, before a SIGTERM comes.
# Each start appends a line with its pid and its session to $1/supervisor-starts.
# With the second argument restart-once, the first start exits with 75 (SUPERVISOR_RESTART_EXIT), as a supervisor
# after a run that changed its code. The first start waits while $1/supervisor-hold-first exists before it exits, as a
# run of the supervisor. A later start waits while $1/supervisor-hold exists before it starts its child,
# as a slow start of tsx. With the second argument fail, each start exits with 3. With the second argument term-75,
# the stub exits with 75 after the exit of its child on SIGTERM, as a supervisor whose stop came after a run that
# changed its code. With the second argument linger, the stub stays after the exit of its child on SIGTERM, as a
# supervisor that does not exit. The stop then sends SIGKILL after the child wrote $1/supervisor-stop.
export STUB_DIR="$1"
echo "$$ $(ps -o sid= -p $$ | tr -d ' ')" >> "$STUB_DIR/supervisor-starts"
if [ "$2" = fail ]; then echo "stub supervisor $$ exits with 3"; exit 3; fi
if [ "$2" = restart-once ] && [ ! -e "$STUB_DIR/supervisor-restarted" ]; then
  : > "$STUB_DIR/supervisor-restarted"
  while [ -e "$STUB_DIR/supervisor-hold-first" ]; do sleep 0.1; done
  echo "stub supervisor $$ exits with 75"
  exit 75
fi
if [ "$2" = restart-once ]; then while [ -e "$STUB_DIR/supervisor-hold" ]; do sleep 0.1; done; fi
if [ "$2" = stubborn ]; then
  on_term='trap "" TERM; echo $$ >> "$STUB_DIR/supervisor-stubborn"'
else
  on_term='trap "echo \$\$ >> \"\$STUB_DIR/supervisor-stop\"; exit 0" TERM'
fi
(cd "${STUB_CWD:-.}" && exec sh -c "$on_term; while :; do sleep 0.1; done" cli.ts supervise) &
child=$!
if [ "$2" = term-75 ]; then
  trap 'kill -TERM "$child" 2>/dev/null; while kill -0 "$child" 2>/dev/null; do wait "$child"; done; exit 75' TERM
else
  trap 'kill -TERM "$child" 2>/dev/null' TERM
fi
env | grep -E '^(WORKTREE|WORKTREE_RUNNER|MAKE[A-Z_]*|MFLAGS|DATA|ENV_FILE|PRIMARY_ENV_FILE|WATCHTOWER_RUN|RUNNER|SUPERVISOR|RUNNER_CWD|DOCKER|COMPOSE|STOP_TIMEOUT|FOO)=' | sed 's/^/stub env /'
echo "stub supervisor $$ api $WATCHTOWER_API_URL"
echo "stub team ${WATCHTOWER_TEAM:-}"
while kill -0 "$child" 2>/dev/null; do wait "$child"; done
if [ "$2" = linger ]; then while :; do sleep 0.1; done; fi
