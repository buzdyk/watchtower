#!/usr/bin/env bash
# Makes the clone of the runner at WATCHTOWER_REPO, /workspace/repos/<name>: a clone of the origin of this checkout.
# post-create.sh runs it. The runner makes its worktrees in the clone with make worktree.
# With a team token and an empty WATCHTOWER_REPO, it makes no clone: the runner clones the repo into
# $WATCHTOWER_HOME/repos/<name> at its start (docs/runner.md of the Watch Tower repo).
set -euo pipefail

cd "$(dirname "$0")/.."

# own gives the directory $1 to the user. A new Docker volume belongs to root.
own() {
  mkdir -p "$1"
  if [ "$(stat -c %u "$1")" != "$(id -u)" ]; then
    sudo chown "$(id -u):$(id -g)" "$1"
  fi
}

repo=${WATCHTOWER_REPO:-}
token=${WATCHTOWER_TOKEN:-}
case "$repo" in
  /workspace/repos/?*) ;;
  "")
    # A team token starts with wtp. (TEAM_TOKEN_PREFIX). The runner checks the rest of it at its start.
    if [[ $token != wtp.* ]]; then
      echo "WATCHTOWER_REPO is empty: set it to /workspace/repos/<name>, or set WATCHTOWER_TOKEN to a team token, in .devcontainer/.env, then rebuild the container." >&2
      exit 1
    fi
    # repos/ and ~/.watchtower are Docker volumes (devcontainer.json).
    own repos
    own "$HOME/.watchtower"
    echo "WATCHTOWER_REPO is empty: the runner clones the repo into \$WATCHTOWER_HOME/repos/<name> at its start."
    exit 0
    ;;
  *)
    echo "WATCHTOWER_REPO must be /workspace/repos/<name>, not '$repo': set it in .devcontainer/.env, then rebuild the container." >&2
    exit 1
    ;;
esac
# repos/ and ~/.watchtower are Docker volumes (devcontainer.json). watchtower start writes the packages of the runner
# into ~/.watchtower also when the clone is at WATCHTOWER_REPO.
own repos
own "$HOME/.watchtower"
if [ ! -d "$repo/.git" ]; then
  [ -n "${GH_TOKEN:-}" ] || { echo "GH_TOKEN is empty: set it in .devcontainer/.env, then rebuild the container." >&2; exit 1; }
  url=$(git remote get-url origin) || { echo "this checkout has no origin to clone." >&2; exit 1; }
  git clone "$url" "$repo"
fi
