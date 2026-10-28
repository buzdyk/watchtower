#!/usr/bin/env bash
# Makes repos/, the target repos of the runner (git-ignored). post-create.sh runs it.
# test/devcontainer.sh runs it with stubs of stat, id, sudo and git.
set -euo pipefail

cd "$(dirname "$0")/.."

# Watch Tower works on its own clone first. The repo is private: the clone needs GH_TOKEN. The
# runner creates its worktrees in this clone with make worktree, and each worktree runs its own
# pnpm install. The clone gets no pnpm install.
# repos/ is a Docker volume (devcontainer.json). A new volume belongs to root: give it to the user.
mkdir -p repos
if [ "$(stat -c %u repos)" != "$(id -u)" ]; then
  sudo chown "$(id -u):$(id -g)" repos
fi
if [ ! -d repos/watchtower/.git ]; then
  if [ -z "${GH_TOKEN:-}" ]; then
    echo "GH_TOKEN is empty: set it in .devcontainer/.env, then rebuild the container." >&2
    exit 1
  fi
  git clone https://github.com/buzdyk/watchtower.git repos/watchtower
fi

# The clone and this checkout share one Docker daemon. make worktree puts the project of the
# main checkout in front of the worktree project, so this project keeps the worktree projects of
# the clone apart from the ones of this checkout. An existing .env is not changed.
if [ ! -f repos/watchtower/.env ]; then
  echo "COMPOSE_PROJECT_NAME=watchtower-runner" >repos/watchtower/.env
  echo "Created repos/watchtower/.env with the compose project watchtower-runner."
fi
