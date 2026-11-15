#!/bin/bash
# Checks .devcontainer/post-start.sh in a temp checkout: a bare origin and a clone of it in
# repos/watchtower. Stubs take the place of docker and make.
set -u
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
fails=0

check() {
  if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi
}

export GIT_CONFIG_GLOBAL="$tmp/gitconfig" GIT_CONFIG_NOSYSTEM=1
git config -f "$GIT_CONFIG_GLOBAL" user.name test
git config -f "$GIT_CONFIG_GLOBAL" user.email test@example.com
git config -f "$GIT_CONFIG_GLOBAL" init.defaultBranch main

# docker info succeeds. make records the pid file as it finds it, then its arguments.
mkdir -p "$tmp/bin"
printf '#!/bin/sh\nexit 0\n' >"$tmp/bin/docker"
printf '#!/bin/sh\n[ -e .data/runner.pid ] && echo "pid file" >>"$MAKE_LOG"\necho "make $*" >>"$MAKE_LOG"\n' >"$tmp/bin/make"
chmod +x "$tmp/bin/docker" "$tmp/bin/make"
export PATH="$tmp/bin:$PATH" MAKE_LOG="$tmp/make.log"

ws="$tmp/workspace"
mkdir -p "$ws/.devcontainer" "$ws/repos"
cp .devcontainer/post-start.sh "$ws/.devcontainer/"

git init -q --bare "$tmp/origin.git"
git clone -q "$tmp/origin.git" "$tmp/upstream" 2>/dev/null
printf '.data/\n.worktrees/\n' >"$tmp/upstream/.gitignore"
git -C "$tmp/upstream" add .gitignore
git -C "$tmp/upstream" commit -q -m one
git -C "$tmp/upstream" push -q origin main 2>/dev/null
git clone -q "$tmp/origin.git" "$ws/repos/watchtower" 2>/dev/null
clone="$ws/repos/watchtower"

# A new commit on origin/main that the clone does not have.
push_commit() {
  git -C "$tmp/upstream" commit -q --allow-empty -m "$1"
  git -C "$tmp/upstream" push -q origin main 2>/dev/null
  git -C "$tmp/upstream" rev-parse HEAD
}
start() {
  : >"$MAKE_LOG"
  out=$(bash "$ws/.devcontainer/post-start.sh" 2>&1)
  rc=$?
}

# Pid files of the primary stack and of worktree stacks, in this checkout and in the clone.
pids=("$ws/.data/runner.pid" "$ws/.worktrees/feat/.data/runner.pid"
  "$ws/.worktrees/user/wt-1/.data/runner.pid" "$clone/.worktrees/wt-2/.data/runner.pid")
for p in "${pids[@]}"; do mkdir -p "$(dirname "$p")" && echo 1 >"$p"; done
head=$(push_commit two)
start
check "a clean clone on main moves to origin/main" '[ $rc -eq 0 ] && [ "$(git -C "$clone" rev-parse HEAD)" = "$head" ]'
check "the stale pid file is gone before make up" '[ "$(cat "$MAKE_LOG")" = "make up" ] && [ ! -e "$ws/.data/runner.pid" ]'
check "the stale pid files of the worktree stacks are gone" \
  '[ ! -e "${pids[1]}" ] && [ ! -e "${pids[2]}" ] && [ ! -e "${pids[3]}" ]'

old=$(git -C "$clone" rev-parse HEAD)
push_commit three >/dev/null
echo change >"$clone/file"
start
check "a clone with local changes stays, with a warning" '[ $rc -eq 0 ] && [ "$(git -C "$clone" rev-parse HEAD)" = "$old" ] && [[ $out == *"has local changes"* ]]'
rm "$clone/file"

git -C "$clone" switch -q -c feature
start
check "a clone on another branch stays, with a warning" '[ $rc -eq 0 ] && [ "$(git -C "$clone" rev-parse main)" = "$old" ] && [[ $out == *"is not on main"* ]]'
git -C "$clone" switch -q main

git -C "$clone" remote set-url origin "$tmp/missing.git"
start
check "a failed fetch warns, and make up still runs" '[ $rc -eq 0 ] && [[ $out == *"git fetch failed"* ]] && [ "$(cat "$MAKE_LOG")" = "make up" ]'

[ $fails -eq 0 ] && echo "all passed" || { echo "$fails failed"; exit 1; }
