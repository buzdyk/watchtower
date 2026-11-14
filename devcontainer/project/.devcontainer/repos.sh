#!/usr/bin/env bash
# Makes the clone of the runner at WATCHTOWER_REPO, /workspace/repos/<name>: a clone of the origin of this checkout.
# post-create.sh runs it. The runner makes its worktrees in the clone with make worktree.
set -euo pipefail

cd "$(dirname "$0")/.."

repo=${WATCHTOWER_REPO:-}
case "$repo" in
  /workspace/repos/?*) ;;
  *)
    echo "WATCHTOWER_REPO must be /workspace/repos/<name>, not '$repo': set it in .devcontainer/.env, then rebuild the container." >&2
    exit 1
    ;;
esac
# repos/ is a Docker volume. A new volume belongs to root: give it to the user.
mkdir -p repos
if [ "$(stat -c %u repos)" != "$(id -u)" ]; then
  sudo chown "$(id -u):$(id -g)" repos
fi
if [ ! -d "$repo/.git" ]; then
  [ -n "${GH_TOKEN:-}" ] || { echo "GH_TOKEN is empty: set it in .devcontainer/.env, then rebuild the container." >&2; exit 1; }
  url=$(git remote get-url origin) || { echo "this checkout has no origin to clone." >&2; exit 1; }
  git clone "$url" "$repo"
fi
