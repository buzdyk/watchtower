#!/bin/sh
# A stand-in for the runner. With "ignore-term" it does not exit on SIGTERM.
# It starts a child in a process group of its own, as pnpm does.
if [ "$1" = ignore-term ]; then trap '' TERM; else trap 'exit 0' TERM; fi
python3 -c 'import os; os.setpgid(0, 0); os.execvp("sleep", ["sleep", "300"])' &
echo "stub runner $$ api $WATCHTOWER_API_URL"
while :; do sleep 0.1; done
