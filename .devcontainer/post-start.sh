#!/usr/bin/env bash
# Runs on every container start: start sshd and Rex, then bring the Watch Tower stack up.
set -euo pipefail

cd "$(dirname "$0")/.."

# sshd on port 2222 and the Rex server, for a Rex client over ssh. A failure here only warns:
# the start continues.
bash .devcontainer/ssh-start.sh || echo "warning: ssh-start.sh failed; no ssh access." >&2

# docker-in-docker's daemon can take a moment after start.
for _ in $(seq 1 30); do
  docker info >/dev/null 2>&1 && break
  sleep 1
done

# Keep the clone of the runner current. A failure here only warns: the start continues.
clone=repos/watchtower
if [ -d "$clone/.git" ]; then
  if ! git -C "$clone" fetch --prune origin; then
    echo "warning: $clone: git fetch failed; the clone can be stale." >&2
  elif [ "$(git -C "$clone" branch --show-current)" != main ]; then
    echo "warning: $clone is not on main; main is not fast-forwarded." >&2
  elif [ -n "$(git -C "$clone" status --porcelain)" ]; then
    echo "warning: $clone has local changes; main is not fast-forwarded." >&2
  elif ! git -C "$clone" merge --ff-only origin/main; then
    echo "warning: $clone: main does not fast-forward to origin/main." >&2
  fi
fi

# No process survives a container restart. The pid in a pid file is from an earlier start, or
# from another container, and another process can now have it: make up would stop that process.
# The worktree stacks have pid files too, in this checkout and in the clone.
find ./.data ./.worktrees ./repos/watchtower -name node_modules -prune -o \
  -path '*/.data/runner.pid' -type f -exec rm -f {} + 2>/dev/null || true

# The api and the web app in compose, then the runner detached.
make up
