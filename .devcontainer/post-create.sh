#!/usr/bin/env bash
# Runs once when the devcontainer is created.
set -euo pipefail

cd "$(dirname "$0")/.."

# Terminal tools: tmux, search, JSON, HTTP.
sudo apt-get update -qq
sudo apt-get install -y -qq --no-install-recommends \
  tmux ripgrep fd-find fzf bat jq httpie htop
sudo rm -rf /var/lib/apt/lists/*
# Debian ships these as fdfind / batcat.
sudo ln -sf /usr/bin/fdfind /usr/local/bin/fd
sudo ln -sf /usr/bin/batcat /usr/local/bin/bat

npm install -g @anthropic-ai/claude-code

# ~/.claude is bind-mounted from the host (credentials); seed ~/.claude.json from the host snapshot
# taken by initializeCommand so Claude skips onboarding. Replaces a missing, empty or corrupt file.
seed=.devcontainer/.claude.json.seed
if ! jq -e . "$HOME/.claude.json" >/dev/null 2>&1 && jq -e . "$seed" >/dev/null 2>&1; then
  cp "$seed" "$HOME/.claude.json"
  chmod 600 "$HOME/.claude.json"
fi
rm -f "$seed"

# GH_TOKEN comes from .devcontainer/.env via --env-file; gh reads it directly. Let git use it
# too: route SSH-style GitHub remotes (git@github.com:...) over HTTPS so the token applies.
if [ -n "${GH_TOKEN:-}" ]; then
  gh auth setup-git
  git config --global url."https://github.com/".insteadOf "git@github.com:"
  git config --global --add url."https://github.com/".insteadOf "ssh://git@github.com/"
fi

# Trust the repo, the target repos and their worktrees. Some shells (for example Claude Code's
# command sandbox) see the bind mount with another owner, and git then refuses the repo as
# "dubious ownership".
for dir in /workspace '/workspace/.worktrees/*' '/workspace/repos/*' '/workspace/repos/*/.worktrees/*'; do
  git config --global --get-all safe.directory | grep -qxF "$dir" ||
    git config --global --add safe.directory "$dir"
done

# Two-line prompt: git branch (when in a repo), then the full working directory. Replaces the base
# image's user@host/branch prompt.
# Also drops the base image's DEBUG trap: it echo -e's every command into the terminal title, so any
# command containing \033 (like the PS1 below) breaks the escape and leaks garbage onto the screen.
# Rewritten on every run: drop any previous block (it always sits at the end of .bashrc) first.
sed -i '/^# watchtower prompt/,$d' "$HOME/.bashrc"
cat >> "$HOME/.bashrc" <<'EOF'
# watchtower prompt
trap - DEBUG
PROMPT_DIRTRIM=0
__watchtower_prompt() {
  local branch
  branch="$(git branch --show-current 2>/dev/null || true)"
  [ -z "$branch" ] && branch="$(git rev-parse --short HEAD 2>/dev/null || true)"
  PS1=''
  [ -n "$branch" ] && PS1='\[\033[1;32m\]'"$branch"'\[\033[0m\]\n'
  PS1+='\[\033[1;34m\]\w\[\033[0m\]$ '
}
PROMPT_COMMAND=__watchtower_prompt
EOF

# .env is git-ignored; seed it from the template on first create.
if [ ! -f .env ]; then
  cp .env.example .env
  echo "Created .env from .env.example."
fi

pnpm install --frozen-lockfile

# The target repos of the runner (git-ignored). Watch Tower works on its own clone first.
# The repo is private: the clone needs GH_TOKEN. The runner creates its worktrees in this clone
# with make worktree, and each worktree runs its own pnpm install. The clone gets no pnpm install.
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
