#!/usr/bin/env bash
# Runs once when the project devcontainer is created: the Claude login, git with GH_TOKEN, and the clone of the
# runner at WATCHTOWER_REPO. With a team token and no WATCHTOWER_REPO, the clone is the work of the runner at its start.
# The feature watchtower-runner starts the runner and the supervisor (postStartCommand).
set -euo pipefail

cd "$(dirname "$0")/.."

npm install -g @anthropic-ai/claude-code

# ~/.claude is bind-mounted from the host (the login). Seed ~/.claude.json from the snapshot of initializeCommand, so
# Claude skips the onboarding. Replaces a missing, empty or corrupt file.
seed=.devcontainer/.claude.json.seed
if ! jq -e . "$HOME/.claude.json" >/dev/null 2>&1 && jq -e . "$seed" >/dev/null 2>&1; then
  cp "$seed" "$HOME/.claude.json"
  chmod 600 "$HOME/.claude.json"
fi
rm -f "$seed"

# gh reads GH_TOKEN. git uses it too, also for a remote of the SSH form.
if [ -n "${GH_TOKEN:-}" ]; then
  gh auth setup-git
  git config --global url."https://github.com/".insteadOf "git@github.com:"
  git config --global --add url."https://github.com/".insteadOf "ssh://git@github.com/"
fi

for dir in /workspace '/workspace/.worktrees/*' '/workspace/repos/*' '/workspace/repos/*/.worktrees/*'; do
  git config --global --get-all safe.directory | grep -qxF "$dir" ||
    git config --global --add safe.directory "$dir"
done

if [ ! -f .env ] && [ -f .env.example ]; then
  cp .env.example .env
  echo "Created .env from .env.example."
fi

bash .devcontainer/repos.sh
