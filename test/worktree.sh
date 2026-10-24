#!/bin/bash
# Checks make worktree and scripts/worktree in temp repos: a bare origin and a clone of it.
# The clone has the Makefile and the script of this checkout. pnpm install is skipped.
set -u
cd "$(dirname "$0")/.."
src=$(pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
fails=0

check() {
  if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi
}
env_of() { sed -n "s/^$2=//p" "$1/.env" | tail -1; }

# Git config of the test only: no user config, no global hooks.
export GIT_CONFIG_GLOBAL="$tmp/gitconfig" GIT_CONFIG_NOSYSTEM=1
git config --global user.name test
git config --global user.email test@example.com
git config --global init.defaultBranch main
export WORKTREE_SKIP_INSTALL=1
unset NAME BRANCH BASE COMPOSE_PROJECT_NAME

git init -q --bare "$tmp/origin.git"
git clone -q "$tmp/origin.git" "$tmp/repo" 2>/dev/null
repo="$tmp/repo"
mkdir -p "$repo/scripts"
cp Makefile "$repo/"
cp scripts/worktree "$repo/scripts/"
printf '.env\n.worktrees/\n' >"$repo/.gitignore"
git -C "$repo" add -A
git -C "$repo" commit -qm base
git -C "$repo" push -q origin main 2>/dev/null

# The primary .env and .devcontainer/.env.
printf 'COMPOSE_PROJECT_NAME=watchtower\nWATCHTOWER_API_PORT=8100\nWATCHTOWER_WEB_PORT=4800\nWATCHTOWER_TOKEN=secret\n' >"$repo/.env"
mkdir -p "$repo/.devcontainer"
echo 'DEV=1' >"$repo/.devcontainer/.env"

mw() { (cd "$repo" && make --no-print-directory worktree "$@"); }

# A new branch from BASE.
git -C "$repo" commit -q --allow-empty -m "local only"
out=$(mw NAME=feat 2>&1); rc=$?
wt="$repo/.worktrees/feat"
check "a new branch: exit 0 and the worktree exists" '[ $rc -eq 0 ] && [ -d "$wt" ]'
check "a new branch is on BRANCH=NAME" '[ "$(git -C "$wt" branch --show-current)" = feat ]'
check "a new branch starts at origin/main, not HEAD" '[ "$(git -C "$wt" rev-parse HEAD)" = "$(git -C "$repo" rev-parse origin/main)" ]'
check "a new branch does not track origin/main" '! git -C "$wt" rev-parse --abbrev-ref "@{upstream}" >/dev/null 2>&1'

# .env copied, with its own project name and ports.
check ".env is copied (the token is there)" '[ "$(env_of "$wt" WATCHTOWER_TOKEN)" = secret ]'
check ".devcontainer/.env is copied" '[ "$(cat "$wt/.devcontainer/.env")" = DEV=1 ]'
check "the project name is watchtower-<name>" '[ "$(env_of "$wt" COMPOSE_PROJECT_NAME)" = watchtower-feat ]'
check "one project name line" '[ "$(grep -c "^COMPOSE_PROJECT_NAME=" "$wt/.env")" -eq 1 ]'
api=$(env_of "$wt" WATCHTOWER_API_PORT); web=$(env_of "$wt" WATCHTOWER_WEB_PORT)
check "the ports are not 0 and not the ports of the primary" \
  '[ "$api" -gt 0 ] && [ "$web" -gt 0 ] && [ "$api" != 8100 ] && [ "$web" != 4800 ] && [ "$api" != "$web" ]'
check "one line per port" '[ "$(grep -c "^WATCHTOWER_API_PORT=" "$wt/.env")" -eq 1 ] && [ "$(grep -c "^WATCHTOWER_WEB_PORT=" "$wt/.env")" -eq 1 ]'
out=$(make -s -C "$wt" -f Makefile -f - print <<<'print: ; @echo $(PROJECT) $$WATCHTOWER_API_URL')
check "make in the worktree uses its project and API port" '[ "$out" = "watchtower-feat http://localhost:$api" ]'

# An existing worktree is not changed.
before=$(cat "$wt/.env")
out=$(mw NAME=feat BASE=does-not-exist 2>&1); rc=$?
check "an existing worktree: exit 0, no change" '[ $rc -eq 0 ] && [ "$(cat "$wt/.env")" = "$before" ] && [[ $out == *"no change"* ]]'

# An existing local branch is used as it is, not put on BASE.
git -C "$repo" branch topic main
git -C "$repo" worktree add -q "$tmp/scratch" topic
git -C "$tmp/scratch" commit -q --allow-empty -m "topic work"
git -C "$repo" worktree remove "$tmp/scratch"
tip=$(git -C "$repo" rev-parse topic)
out=$(cd "$repo" && NAME=topic-wt BRANCH=topic make --no-print-directory worktree 2>&1); rc=$?
check "a local branch (env form, as the runner calls it): its commits are there" \
  '[ $rc -eq 0 ] && [ "$(git -C "$repo/.worktrees/topic-wt" rev-parse HEAD)" = "$tip" ]'

# A branch on origin only: git makes a tracking branch.
git clone -q "$tmp/origin.git" "$tmp/other" 2>/dev/null
git -C "$tmp/other" checkout -q -b pr-branch
git -C "$tmp/other" commit -q --allow-empty -m "pr work"
git -C "$tmp/other" push -q origin pr-branch 2>/dev/null
tip=$(git -C "$tmp/other" rev-parse HEAD)
out=$(mw NAME=pr-branch 2>&1); rc=$?
wt="$repo/.worktrees/pr-branch"
check "a branch on origin only: its commits are there" '[ $rc -eq 0 ] && [ "$(git -C "$wt" rev-parse HEAD)" = "$tip" ]'
check "a branch on origin only: it tracks origin" '[ "$(git -C "$wt" rev-parse --abbrev-ref "@{upstream}")" = origin/pr-branch ]'

# A branch on origin only, with slashes, as Linear names it (the runner form).
git -C "$tmp/other" checkout -q -b user/wt-101-a-feature
git -C "$tmp/other" commit -q --allow-empty -m "slash work"
git -C "$tmp/other" push -q origin user/wt-101-a-feature 2>/dev/null
slash_tip=$(git -C "$tmp/other" rev-parse HEAD)
out=$(cd "$repo" && NAME=wt-101 BRANCH=user/wt-101-a-feature make --no-print-directory worktree 2>&1); rc=$?
wt="$repo/.worktrees/wt-101"
check "a branch with slashes on origin only: its commits, and it tracks origin" \
  '[ $rc -eq 0 ] && [ "$(git -C "$wt" rev-parse HEAD)" = "$slash_tip" ] && [ "$(git -C "$wt" rev-parse --abbrev-ref "@{upstream}")" = origin/user/wt-101-a-feature ]'

# BASE can be any ref, e.g. refs/pr/<n>.
git -C "$repo" fetch -q origin "pr-branch:refs/pr/7"
out=$(mw NAME=review-7 BRANCH=review-7 BASE=refs/pr/7 2>&1); rc=$?
check "BASE=refs/pr/<n> gives a new branch at that ref" \
  '[ $rc -eq 0 ] && [ "$(git -C "$repo/.worktrees/review-7" rev-parse HEAD)" = "$tip" ]'

# No .env in the main checkout: the worktree gets a new one.
rm "$repo/.env" "$repo/.devcontainer/.env"
out=$(mw NAME=bare 2>&1); rc=$?
wt="$repo/.worktrees/bare"
check "no .env: a new .env with the project name and ports" \
  '[ $rc -eq 0 ] && [ "$(env_of "$wt" COMPOSE_PROJECT_NAME)" = watchtower-bare ] && [ "$(env_of "$wt" WATCHTOWER_API_PORT)" -gt 0 ] && [ ! -e "$wt/.devcontainer/.env" ]'

# The ports of the other worktrees go to the port picker as ports to avoid: a stack that is
# not up does not hold its ports. A node wrapper records the arguments of the picker.
mkdir -p "$tmp/bin" "$repo/.worktrees/idle"
printf 'WATCHTOWER_API_PORT=40001\r\nWATCHTOWER_WEB_PORT=40002\n' >"$repo/.worktrees/idle/.env"
real_node=$(command -v node)
printf '#!/bin/sh\necho "$@" >"%s/node-args"\nexec "%s" "$@"\n' "$tmp" "$real_node" >"$tmp/bin/node"
chmod +x "$tmp/bin/node"
out=$(PATH="$tmp/bin:$PATH" mw NAME=ports 2>&1); rc=$?
check "the ports of other worktrees (also with CRLF) are avoided" \
  '[ $rc -eq 0 ] && grep -qw 40001 "$tmp/node-args" && grep -qw 40002 "$tmp/node-args"'
rm -rf "$repo/.worktrees/idle"

# A failed run removes the worktree and the new branch, so the next run starts again.
printf '#!/bin/sh\nexit 1\n' >"$tmp/bin/pnpm"
chmod +x "$tmp/bin/pnpm"
out=$(PATH="$tmp/bin:$PATH" WORKTREE_SKIP_INSTALL= mw NAME=broken 2>&1); rc=$?
check "a failed install: exit 1, no worktree, no branch" \
  '[ $rc -ne 0 ] && [ ! -e "$repo/.worktrees/broken" ] && ! git -C "$repo" show-ref --verify --quiet refs/heads/broken && ! git -C "$repo" worktree list | grep -q broken'
out=$(mw NAME=broken 2>&1); rc=$?
check "the next run after a failure makes the worktree with its own project" \
  '[ $rc -eq 0 ] && [[ $out != *"no change"* ]] && [ "$(env_of "$repo/.worktrees/broken" COMPOSE_PROJECT_NAME)" = watchtower-broken ]'
git -C "$repo" branch keep main
out=$(PATH="$tmp/bin:$PATH" WORKTREE_SKIP_INSTALL= mw NAME=keep 2>&1); rc=$?
check "a failed run keeps a branch that it did not make" \
  '[ $rc -ne 0 ] && [ ! -e "$repo/.worktrees/keep" ] && git -C "$repo" show-ref --verify --quiet refs/heads/keep'

# A quote or a backtick in BRANCH does not go into the shell text of the recipe.
out=$(cd "$repo" && NAME=quoted BRANCH='q"b`x' make --no-print-directory worktree 2>&1); rc=$?
check "a quote and a backtick in BRANCH: exit 0, the branch has that name" \
  '[ $rc -eq 0 ] && [ "$(git -C "$repo/.worktrees/quoted" branch --show-current)" = "q\"b\`x" ]'

# Errors.
out=$(mw 2>&1); rc=$?
check "no NAME: exit 1 with a message" '[ $rc -ne 0 ] && [[ $out == *"NAME is required"* ]]'
out=$(mw NAME=bad BASE=no-such-ref 2>&1); rc=$?
check "a BASE that is not a ref: exit 1 with a message" '[ $rc -ne 0 ] && [[ $out == *"is not a commit"* ]] && [ ! -e "$repo/.worktrees/bad" ]'

out=$(mw NAME=../escape 2>&1); rc=$?
check "a NAME with '..': exit 1, nothing outside .worktrees/" '[ $rc -ne 0 ] && [[ $out == *"part"* ]] && [ ! -e "$repo/escape" ]'

[ $fails -eq 0 ] && echo "all passed" || { echo "$fails failed"; exit 1; }
