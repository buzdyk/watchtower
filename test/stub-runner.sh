#!/bin/sh
# A stand-in for the runner. The first argument marks the test run, so a test counts only its own stubs.
# With "ignore-term" as the second argument, it does not exit on SIGTERM, and its children do not either.
# The stub has the shape of pnpm and the runner. The stub is pnpm: it starts the script in a process
# group of its own, in STUB_CWD. On SIGTERM it gives SIGTERM to that group, and it exits when the script
# exits. The script is the outer process: a "sh -c" with an INT trap that waits on the inner process, as
# the script of pnpm waits on tsx. The outer process has no TERM trap, so SIGTERM to it kills only the
# outer process. The inner process is the runner: on SIGTERM it writes its pid to the file
# $1/clean-stop and exits. Both have "cli.ts serve" in their command line, as tsx and node do.
# With STUB_DELAY set, the stub sleeps that many seconds before it starts the script, as a slow start does.
if [ "${2:-}" = ignore-term ]; then trap '' TERM; inner='while :; do sleep 0.1; done'
else inner='trap "echo \$\$ >> \"\$STUB_DIR/clean-stop\"; exit 0" TERM; while :; do sleep 0.1; done'; fi
export STUB_DIR="$1" STUB_INNER="$inner"
[ -z "${STUB_DELAY:-}" ] || sleep "$STUB_DELAY"
outer='trap "" INT; sh -c "$STUB_INNER" cli.ts serve inner; :'
(cd "${STUB_CWD:-.}" && exec python3 -c 'import os, sys; os.setpgid(0, 0); os.execvp("sh", ["sh", "-c", sys.argv[1], "cli.ts", "serve"])' "$outer") &
child=$!
[ "${2:-}" = ignore-term ] || trap 'kill -TERM -- "-$child" 2>/dev/null' TERM
env | grep -E '^(WORKTREE|WORKTREE_RUNNER|MAKE[A-Z_]*|MFLAGS|DATA|ENV_FILE|PRIMARY_ENV_FILE|RUNNER|SUPERVISOR|RUNNER_CWD|DOCKER|COMPOSE|STOP_TIMEOUT|FOO)=' | sed 's/^/stub env /'
echo "stub team ${WATCHTOWER_TEAM:-}"
# This line comes after the trap: it marks the stub as ready.
echo "stub runner $$ api $WATCHTOWER_API_URL"
while kill -0 "$child" 2>/dev/null; do wait "$child"; done
