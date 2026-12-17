#!/bin/bash
# Checks make worktree, scripts/worktree, make install and scripts/install-deps in temp repos: a bare origin and a clone of it.
# The clone has the Makefile and the script of this checkout. WORKTREE_SKIP_INSTALL=1 skips
# pnpm install. The checks of an install use a fake pnpm on PATH.
set -u
cd "$(dirname "$0")/.."
src=$(pwd)
tmp=$(mktemp -d)
# chmod first: a check makes a directory read-only.
trap 'chmod -R u+w "$tmp" 2>/dev/null; rm -rf "$tmp"' EXIT
fails=0

check() {
  if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi
}
env_of() { sed -n "s/^$2=//p" "$1/.env" | tail -1; }

# Git config of the test only: no user config, no global hooks.
export GIT_CONFIG_GLOBAL="$tmp/gitconfig" GIT_CONFIG_NOSYSTEM=1
git config -f "$GIT_CONFIG_GLOBAL" user.name test
git config -f "$GIT_CONFIG_GLOBAL" user.email test@example.com
git config -f "$GIT_CONFIG_GLOBAL" init.defaultBranch main
export WORKTREE_SKIP_INSTALL=1
unset NAME BRANCH BASE COMPOSE_PROJECT_NAME

git init -q --bare "$tmp/origin.git"
git clone -q "$tmp/origin.git" "$tmp/repo" 2>/dev/null
repo="$tmp/repo"
mkdir -p "$repo/scripts"
cp Makefile "$repo/"
cp scripts/worktree scripts/install-deps "$repo/scripts/"
printf '.env\n.worktrees/\n.data/\n' >"$repo/.gitignore"
git -C "$repo" add -A
git -C "$repo" commit -qm base
git -C "$repo" push -q origin main 2>/dev/null

# The primary .env and .devcontainer/.env.
printf 'COMPOSE_PROJECT_NAME=watchtower\nWATCHTOWER_API_PORT=8100\nWATCHTOWER_WEB_PORT=4800\nWATCHTOWER_TOKEN=secret\n' >"$repo/.env"
mkdir -p "$repo/.devcontainer"
echo 'DEV=1' >"$repo/.devcontainer/.env"

# A database in the primary checkout. A new worktree does not get it.
mkdir -p "$repo/.data/pg" && echo primary >"$repo/.data/pg/PG_VERSION"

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
check "the database of a new worktree starts empty" '[ ! -e "$wt/.data/pg" ]'
check "the worktree .env gets no database value" '! grep -qE "^(DATABASE_URL|POSTGRES_|WATCHTOWER_(DB|PG|UID|GID))" "$wt/.env"'
check "one line per port" '[ "$(grep -c "^WATCHTOWER_API_PORT=" "$wt/.env")" -eq 1 ] && [ "$(grep -c "^WATCHTOWER_WEB_PORT=" "$wt/.env")" -eq 1 ]'
out=$(make -s -C "$wt" -f Makefile -f - print <<<'print: ; @echo $(PROJECT) $$WATCHTOWER_API_URL')
check "make in the worktree uses its project and API port" '[ "$out" = "watchtower-feat http://localhost:$api" ]'

# The bundle of WT for the stack of a new worktree: the current version of the primary api, in
# .bundles/wt.json of the worktree. A fake primary api answers GET /teams/WT/bundle with version 7,
# and writes the Authorization header that it gets to $tmp/bundle-auth. WORKTREE_BUNDLE_SRC runs the
# bundle export of this checkout: the temp repo has no packages/api.
node -e '
const fs = require("fs");
const dir = process.argv[1];
require("http").createServer((req, res) => {
  fs.writeFileSync(dir + "/bundle-auth", String(req.headers.authorization));
  res.setHeader("content-type", "application/json");
  if (req.url !== "/teams/WT/bundle") { res.statusCode = 404; return res.end(JSON.stringify({ error: "no route" })); }
  res.end(JSON.stringify({ id: "v7", bundle: "wt", number: 7, note: "", createdAt: "2026-11-13T00:00:00.000Z",
    files: [{ path: "docs/agents/prose.md", content: "Prose\\n", executable: false }] }));
}).listen(0, function () {
  fs.writeFileSync(dir + "/bundle-api.tmp", String(this.address().port));
  fs.renameSync(dir + "/bundle-api.tmp", dir + "/bundle-api");
});' "$tmp" &
bundle_pid=$!
trap 'kill "$bundle_pid" 2>/dev/null; chmod -R u+w "$tmp" 2>/dev/null; rm -rf "$tmp"' EXIT
for _ in $(seq 50); do [ -s "$tmp/bundle-api" ] && break; sleep 0.1; done
bundle_port=$(cat "$tmp/bundle-api")
sed -i "s/^WATCHTOWER_API_PORT=.*/WATCHTOWER_API_PORT=$bundle_port/" "$repo/.env"
out=$(WORKTREE_BUNDLE_SRC="$src" mw NAME=bundled 2>&1); rc=$?
wbf="$repo/.worktrees/bundled/.bundles/wt.json"
check "a new worktree gets the current version of the primary api in .bundles/wt.json" \
  '[ $rc -eq 0 ] && [ "$(node -p "require(process.argv[1]).number" "$wbf")" = 7 ] && [[ $out == *"bundle-export: version 7 of bundle wt to .bundles/wt.json from the primary api at http://localhost:$bundle_port"* ]]'
check "the bundle export sends the token of the primary .env, and the output does not show it" \
  '[ "$(cat "$tmp/bundle-auth")" = "Bearer secret" ] && [[ $out != *secret* ]]'
kill "$bundle_pid" 2>/dev/null; wait "$bundle_pid" 2>/dev/null
out=$(WORKTREE_BUNDLE_SRC="$src" mw NAME=bundle-down 2>&1); rc=$?
check "the primary api does not answer: exit 0, one WARN line that names the starter bundle, no .bundles/wt.json" \
  '[ $rc -eq 0 ] && [ "$(printf "%s\n" "$out" | grep -c "^WARN: no bundle of WT from the primary api at http://localhost:$bundle_port (bundle-export: the api at .*did not answer: .*); the stack of the worktree seeds the bundle of WT from the starter bundle (bundles/starter/)\.$")" -eq 1 ] && [ ! -e "$repo/.worktrees/bundle-down/.bundles/wt.json" ] && [ "$(printf "%s\n" "$out" | tail -1)" = "WORKTREE=$repo/.worktrees/bundle-down" ] && [[ $out != *secret* ]]'
sed -i "s/^WATCHTOWER_API_PORT=.*/WATCHTOWER_API_PORT=8100/" "$repo/.env"
out=$(mw NAME=bundle-none 2>&1); rc=$?
check "a worktree with no pnpm install: exit 0, a line that names the starter bundle, no WARN" \
  '[ $rc -eq 0 ] && [[ $out == *"no bundle export in $repo/.worktrees/bundle-none (no pnpm install, or no bundle-export.ts): the stack of the worktree seeds the bundle of WT from the starter bundle (bundles/starter/)"* ]] && [[ $out != *WARN* ]] && [ ! -e "$repo/.worktrees/bundle-none/.bundles" ]'

# An existing worktree is not changed.
before=$(cat "$wt/.env")
out=$(mw NAME=feat BASE=does-not-exist 2>&1); rc=$?
check "an existing worktree: exit 0, no change" '[ $rc -eq 0 ] && [ "$(cat "$wt/.env")" = "$before" ] && [[ $out == *"no change"* ]]'
check "an existing worktree: the output ends with WORKTREE=<path>" '[ "$(printf "%s\n" "$out" | tail -1)" = "WORKTREE=$wt" ]'

# An existing local branch is used as it is, not put on BASE.
git -C "$repo" branch topic main
git -C "$repo" worktree add -q "$tmp/scratch" topic
git -C "$tmp/scratch" commit -q --allow-empty -m "topic work"
git -C "$repo" worktree remove "$tmp/scratch"
tip=$(git -C "$repo" rev-parse topic)
out=$(cd "$repo" && NAME=topic-wt BRANCH=topic make --no-print-directory worktree 2>&1); rc=$?
check "a local branch (env form, as the runner calls it): its commits are there" \
  '[ $rc -eq 0 ] && [ "$(git -C "$repo/.worktrees/topic-wt" rev-parse HEAD)" = "$tip" ]'

# A local branch behind origin/<branch>: the script fast-forwards it.
git -C "$repo" branch behind main
git -C "$repo" push -q origin behind 2>/dev/null
git clone -q "$tmp/origin.git" "$tmp/up" 2>/dev/null
git -C "$tmp/up" checkout -q -B behind origin/behind
git -C "$tmp/up" commit -q --allow-empty -m "behind work on origin"
git -C "$tmp/up" push -q origin behind 2>/dev/null
behind_tip=$(git -C "$tmp/up" rev-parse HEAD)
out=$(mw NAME=behind 2>&1); rc=$?
check "a local branch behind origin: it is fast-forwarded to origin" \
  '[ $rc -eq 0 ] && [ "$(git -C "$repo/.worktrees/behind" rev-parse HEAD)" = "$behind_tip" ] && [[ $out == *"fast-forwarded"* ]] && [[ $out != *WARN* ]]'
check "the output ends with WORKTREE=<path>" \
  '[ "$(printf "%s\n" "$out" | tail -1)" = "WORKTREE=$repo/.worktrees/behind" ]'

# A local branch that has diverged from origin/<branch>: a warning, and the local branch.
git -C "$repo" branch split main
git -C "$repo" push -q origin split 2>/dev/null
git -C "$tmp/up" fetch -q origin
git -C "$tmp/up" checkout -q -B split origin/split
git -C "$tmp/up" commit -q --allow-empty -m "split on origin"
git -C "$tmp/up" push -q origin split 2>/dev/null
git -C "$repo" worktree add -q "$tmp/scratch" split
git -C "$tmp/scratch" commit -q --allow-empty -m "split local"
git -C "$repo" worktree remove "$tmp/scratch"
split_tip=$(git -C "$repo" rev-parse split)
out=$(mw NAME=split 2>&1); rc=$?
check "a local branch that has diverged: a warning, and the local commits" \
  '[ $rc -eq 0 ] && [ "$(git -C "$repo/.worktrees/split" rev-parse HEAD)" = "$split_tip" ] && [[ $out == *"WARN: split and origin/split have diverged"* ]]'

# A local branch behind origin/<branch>, and git refuses the fast-forward: a post-checkout
# hook puts an untracked file where the origin commit adds a file. A warning, and the local
# branch, with no change to the files.
git -C "$repo" branch blocked main
git -C "$repo" push -q origin blocked 2>/dev/null
git -C "$tmp/up" fetch -q origin
git -C "$tmp/up" checkout -q -B blocked origin/blocked
echo origin >"$tmp/up/blocked.txt"
git -C "$tmp/up" add blocked.txt
git -C "$tmp/up" commit -qm "blocked on origin"
git -C "$tmp/up" push -q origin blocked 2>/dev/null
blocked_tip=$(git -C "$repo" rev-parse blocked)
mkdir -p "$tmp/hooks"
printf '#!/bin/sh
echo local >blocked.txt
' >"$tmp/hooks/post-checkout"
chmod +x "$tmp/hooks/post-checkout"
out=$(GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0="$tmp/hooks" mw NAME=blocked 2>&1); rc=$?
wb="$repo/.worktrees/blocked"
check "a fast-forward that git refuses: exit 0, a warning, the local branch, no change to the files" \
  '[ $rc -eq 0 ] && [[ $out == *"WARN: the fast-forward of blocked to origin/blocked failed"* ]] && [ "$(git -C "$wb" rev-parse HEAD)" = "$blocked_tip" ] && [ "$(git -C "$repo" rev-parse blocked)" = "$blocked_tip" ] && [ -z "$(git -C "$wb" status --porcelain --untracked-files=no)" ] && [ "$(cat "$wb/blocked.txt")" = local ] && [ "$(printf "%s\n" "$out" | tail -1)" = "WORKTREE=$wb" ]'
warn=$(printf "%s\n" "$out" | grep "^WARN: the fast-forward")
check "a fast-forward that git refuses: git's reason in the one WARN line, no raw git lines" \
  '[ "$(printf "%s\n" "$warn" | wc -l)" -eq 1 ] && [[ $warn == *"failed (error: "*"blocked.txt"*"); the worktree uses the local branch." ]] && ! printf "%s\n" "$out" | grep -q "^error:"'

# A local branch ahead of origin/<branch>: no change, no warning.
git -C "$repo" worktree add -q --no-track -b behind-ahead "$tmp/scratch" origin/behind
git -C "$tmp/scratch" push -q origin behind-ahead 2>/dev/null
git -C "$tmp/scratch" commit -q --allow-empty -m "ahead local"
git -C "$repo" worktree remove "$tmp/scratch"
ahead_tip=$(git -C "$repo" rev-parse behind-ahead)
git -C "$repo" fetch -q origin
out=$(mw NAME=behind-ahead 2>&1); rc=$?
check "a local branch ahead of origin: the local commits, no warning" \
  '[ $rc -eq 0 ] && [ "$(git -C "$repo/.worktrees/behind-ahead" rev-parse HEAD)" = "$ahead_tip" ] && [[ $out != *WARN* ]] && [[ $out != *fast-forwarded* ]]'

# The branch is checked out in a worktree of another name: the script reports that worktree
# and does not change it. The runner names its worktree after the issue key.
before=$(cat "$repo/.worktrees/behind/.env")
out=$(cd "$repo" && NAME=wt-7 BRANCH=behind make --no-print-directory worktree 2>&1); rc=$?
check "a branch in another worktree: exit 0, WORKTREE=<that path>, no new worktree" \
  '[ $rc -eq 0 ] && [ "$(printf "%s\n" "$out" | tail -1)" = "WORKTREE=$repo/.worktrees/behind" ] && [ ! -e "$repo/.worktrees/wt-7" ] && [ "$(cat "$repo/.worktrees/behind/.env")" = "$before" ]'
# The branch is checked out in the primary checkout, or in a worktree that is not under
# .worktrees/: the script refuses. It does not use that checkout and makes no worktree.
out=$(cd "$repo" && NAME=wt-9 BRANCH=main make --no-print-directory worktree 2>&1); rc=$?
check "a branch in the primary checkout: exit 1, a message, no WORKTREE=, no new worktree" \
  '[ $rc -ne 0 ] && [[ $out == *"checked out in $repo"*"another branch"* ]] && [[ $out != *WORKTREE=* ]] && [ ! -e "$repo/.worktrees/wt-9" ]'
git -C "$repo" worktree add -q -b outside "$tmp/outside" main
out=$(cd "$repo" && NAME=wt-10 BRANCH=outside make --no-print-directory worktree 2>&1); rc=$?
check "a branch in a worktree outside .worktrees/: exit 1, no WORKTREE=, no new worktree" \
  '[ $rc -ne 0 ] && [[ $out == *"checked out in $tmp/outside"* ]] && [[ $out != *WORKTREE=* ]] && [ ! -e "$repo/.worktrees/wt-10" ]'
# A directory whose name starts with .worktrees is not .worktrees/.
git -C "$repo" worktree add -q -b prefix-trap "$repo/.worktreesfoo" main
out=$(cd "$repo" && NAME=wt-11 BRANCH=prefix-trap make --no-print-directory worktree 2>&1); rc=$?
check "a branch in .worktreesfoo/: exit 1, no WORKTREE=, no new worktree" \
  '[ $rc -ne 0 ] && [[ $out != *WORKTREE=* ]] && [ ! -e "$repo/.worktrees/wt-11" ]'
git -C "$repo" worktree remove --force "$tmp/outside"
git -C "$repo" worktree remove --force "$repo/.worktreesfoo"
# .worktrees is a symlink: git records the worktree path in the target of the symlink. A
# branch in a worktree there is a branch under .worktrees/. A clone of its own, so that the
# symlink does not change the checks after this one.
git clone -q "$tmp/origin.git" "$tmp/linked" 2>/dev/null
mkdir "$tmp/linked-target"
ln -s "$tmp/linked-target" "$tmp/linked/.worktrees"
git -C "$tmp/linked" worktree add -q -b in-link "$tmp/linked/.worktrees/in-link" main
out=$(cd "$tmp/linked" && NAME=wt-14 BRANCH=in-link make --no-print-directory worktree 2>&1); rc=$?
check "a branch in a worktree under a symlinked .worktrees/: exit 0, WORKTREE=<that path>" \
  '[ $rc -eq 0 ] && [ "$(printf "%s\n" "$out" | tail -1)" = "WORKTREE=$tmp/linked-target/in-link" ] && [ ! -e "$tmp/linked/.worktrees/wt-14" ]'
out=$(cd "$tmp/linked" && NAME=wt-15 BRANCH=main make --no-print-directory worktree 2>&1); rc=$?
check "a symlinked .worktrees/: a branch in the primary checkout is refused" \
  '[ $rc -ne 0 ] && [[ $out == *"checked out in $tmp/linked,"* ]] && [[ $out != *WORKTREE=* ]] && [ ! -e "$tmp/linked/.worktrees/wt-15" ]'
# Many worktrees, and the match (the primary checkout) is the first entry. git worktree list
# writes more than awk reads before its match. An early exit of awk stops git with SIGPIPE
# (exit 141). The search reads all of the list.
pad=$(printf 'p%.0s' {1..150})
for i in $(seq 1 60); do
  git -C "$repo" worktree add -q --detach --no-checkout "$tmp/many/$pad-$i" main
done
out=$(cd "$repo" && NAME=wt-12 BRANCH=main make --no-print-directory worktree 2>&1); rc=$?
check "many worktrees: the refusal for the primary checkout, not exit 141" \
  '[ $rc -ne 0 ] && [[ $out == *"checked out in $repo,"* ]] && [[ $out != *"exit 141"* ]] && [ ! -e "$repo/.worktrees/wt-12" ]'
rm -rf "$tmp/many"
git -C "$repo" worktree prune
# A worktree that was deleted without git: its entry is pruned, and a new worktree is made.
git -C "$repo" worktree add -q -b split-gone "$tmp/gone" main
rm -rf "$tmp/gone"
out=$(mw NAME=split-gone 2>&1); rc=$?
check "a branch in a deleted worktree: a new worktree on the branch" \
  '[ $rc -eq 0 ] && [ "$(git -C "$repo/.worktrees/split-gone" branch --show-current)" = split-gone ]'
# A locked worktree that was deleted without git: git worktree prune keeps its entry. The
# script fails with a message, and does not report the missing directory.
git -C "$repo" worktree add -q -b locked-gone "$tmp/lk-gone" main
git -C "$repo" worktree lock "$tmp/lk-gone"
rm -rf "$tmp/lk-gone"
out=$(mw NAME=locked-gone 2>&1); rc=$?
check "a branch in a locked worktree that is missing: exit 1, a message, no WORKTREE=" \
  '[ $rc -ne 0 ] && [[ $out == *"checked out in $tmp/lk-gone, a locked worktree that is missing"* ]] && [[ $out != *WORKTREE=* ]] && [ ! -e "$repo/.worktrees/locked-gone" ]'
git -C "$repo" worktree unlock "$tmp/lk-gone"
git -C "$repo" worktree prune
# A branch behind origin, in a rebase in a worktree under .worktrees/: git worktree list shows
# that worktree as detached. The script fails, and does not move the branch under the rebase.
wr="$repo/.worktrees/rebasing"
git -C "$repo" worktree add -q -b mid-rebase "$wr" main
git -C "$wr" switch -q -c onto-side
echo side >"$wr/c.txt"; git -C "$wr" add c.txt; git -C "$wr" commit -qm side
git -C "$wr" switch -q mid-rebase
echo mine >"$wr/c.txt"; git -C "$wr" add c.txt; git -C "$wr" commit -qm mine
git -C "$wr" push -q origin mid-rebase 2>/dev/null
git -C "$tmp/up" fetch -q origin
git -C "$tmp/up" checkout -q -B mid-rebase origin/mid-rebase
git -C "$tmp/up" commit -q --allow-empty -m "mid-rebase on origin"
git -C "$tmp/up" push -q origin mid-rebase 2>/dev/null
mine_tip=$(git -C "$repo" rev-parse mid-rebase)
git -C "$wr" rebase onto-side >/dev/null 2>&1
out=$(cd "$repo" && NAME=wt-13 BRANCH=mid-rebase make --no-print-directory worktree 2>&1); rc=$?
check "a branch in a rebase in another worktree: exit 1, the branch does not move" \
  '[ $rc -ne 0 ] && [ "$(git -C "$repo" rev-parse mid-rebase)" = "$mine_tip" ] && [[ $out == *"already used by worktree"* ]] && [ ! -e "$repo/.worktrees/wt-13" ]'
git -C "$wr" rebase --abort
git -C "$repo" worktree remove --force "$wr"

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

# A branch on origin and on a second remote: the script asks for origin/<branch>. A plain
# `git worktree add <path> <branch>` does not choose between two remotes.
git init -q --bare "$tmp/fork.git"
git -C "$tmp/other" checkout -q -b twin main
git -C "$tmp/other" commit -q --allow-empty -m "twin on origin"
git -C "$tmp/other" push -q origin twin 2>/dev/null
twin_tip=$(git -C "$tmp/other" rev-parse HEAD)
git -C "$tmp/other" commit -q --allow-empty -m "twin on fork"
git -C "$tmp/other" push -q "$tmp/fork.git" twin 2>/dev/null
git -C "$repo" remote add fork "$tmp/fork.git"
git -C "$repo" fetch -q fork
out=$(mw NAME=twin 2>&1); rc=$?
wt="$repo/.worktrees/twin"
check "a branch on origin and on a second remote: it is the origin branch, and it tracks origin" \
  '[ $rc -eq 0 ] && [ "$(git -C "$wt" rev-parse HEAD)" = "$twin_tip" ] && [ "$(git -C "$wt" rev-parse --abbrev-ref "@{upstream}")" = origin/twin ]'

# The project of the main checkout is the prefix of the worktree project. The runner clone has
# COMPOSE_PROJECT_NAME=watchtower-runner, so a worktree with the same NAME gets another project.
git clone -q "$tmp/origin.git" "$tmp/runner" 2>/dev/null
printf 'COMPOSE_PROJECT_NAME=watchtower-runner\r\n' >"$tmp/runner/.env"
out=$(cd "$tmp/runner" && make --no-print-directory worktree NAME=same 2>&1); rc=$?
check "a checkout with the project watchtower-runner: the project is watchtower-runner-<name>" \
  '[ $rc -eq 0 ] && [ "$(env_of "$tmp/runner/.worktrees/same" COMPOSE_PROJECT_NAME)" = watchtower-runner-same ]'
out=$(mw NAME=same 2>&1); rc=$?
check "a checkout with the project watchtower: the project is watchtower-<name>" \
  '[ $rc -eq 0 ] && [ "$(env_of "$repo/.worktrees/same" COMPOSE_PROJECT_NAME)" = watchtower-same ]'
check "the same NAME in the two checkouts gives two projects" \
  '[ "$(env_of "$tmp/runner/.worktrees/same" COMPOSE_PROJECT_NAME)" != "$(env_of "$repo/.worktrees/same" COMPOSE_PROJECT_NAME)" ]'
out=$(cd "$tmp/runner" && make --no-print-directory worktree NAME=User/Wt.1 2>&1); rc=$?
check "a NAME with '/', '.' and capitals: a valid project name" \
  '[ $rc -eq 0 ] && [ "$(env_of "$tmp/runner/.worktrees/User/Wt.1" COMPOSE_PROJECT_NAME)" = watchtower-runner-user-wt-1 ]'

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
# NAME=a/b/c: a worktree three levels down. The script does not read node_modules.
mkdir -p "$repo/.worktrees/a/b/c" "$repo/.worktrees/a/node_modules/pkg"
printf 'WATCHTOWER_API_PORT=40011\nWATCHTOWER_WEB_PORT=40012\n' >"$repo/.worktrees/a/b/c/.env"
# The marker of the node_modules .env is above 65535: the picker (listen(0), a port of the OS
# range for ephemeral ports, 32768-60999 on Linux) never gives it to a worktree of an earlier check.
printf 'WATCHTOWER_API_PORT=70021\n' >"$repo/.worktrees/a/node_modules/pkg/.env"
real_node=$(command -v node)
printf '#!/bin/sh\necho "$@" >"%s/node-args"\nexec "%s" "$@"\n' "$tmp" "$real_node" >"$tmp/bin/node"
chmod +x "$tmp/bin/node"
out=$(PATH="$tmp/bin:$PATH" mw NAME=ports 2>&1); rc=$?
check "the ports of other worktrees (also with CRLF) are avoided" \
  '[ $rc -eq 0 ] && grep -qw 40001 "$tmp/node-args" && grep -qw 40002 "$tmp/node-args"'
check "the ports of a worktree three levels down are avoided" \
  'grep -qw 40011 "$tmp/node-args" && grep -qw 40012 "$tmp/node-args"'
check "a .env in node_modules is not read" '! grep -qw 70021 "$tmp/node-args"'
rm -rf "$repo/.worktrees/idle" "$repo/.worktrees/a"

# scripts/worktree reads a .env as env_of of the Makefile does. Each form of a port line in the
# primary .env or in a worktree .env puts the port in the avoid list. The API and web lines of
# one file have the same form.
mkdir -p "$repo/.worktrees/f1" "$repo/.worktrees/f2" "$repo/.worktrees/f3" "$repo/.worktrees/f4" \
  "$repo/.worktrees/f5" "$repo/.worktrees/f6" "$repo/.worktrees/f7" "$repo/.worktrees/f8" \
  "$repo/.worktrees/f9"
printf 'export WATCHTOWER_API_PORT=40101\nexport WATCHTOWER_WEB_PORT=40201\n' >"$repo/.worktrees/f1/.env"
printf 'WATCHTOWER_API_PORT="40102"\nWATCHTOWER_WEB_PORT="40202"\n' >"$repo/.worktrees/f2/.env"
printf "WATCHTOWER_API_PORT='40103'\nWATCHTOWER_WEB_PORT='40203'\n" >"$repo/.worktrees/f3/.env"
printf '  WATCHTOWER_API_PORT = 40104\n  WATCHTOWER_WEB_PORT = 40204\n' >"$repo/.worktrees/f4/.env"
printf 'WATCHTOWER_API_PORT: 40105\nWATCHTOWER_WEB_PORT: 40205\n' >"$repo/.worktrees/f5/.env"
printf 'WATCHTOWER_API_PORT=40106 # api\nWATCHTOWER_WEB_PORT=40206 # web\n' >"$repo/.worktrees/f6/.env"
printf 'WATCHTOWER_API_PORT=40107\r\nWATCHTOWER_WEB_PORT=40207\r\n' >"$repo/.worktrees/f7/.env"
printf 'WATCHTOWER_API_PORT=40109   \nWATCHTOWER_WEB_PORT=40209  \n' >"$repo/.worktrees/f9/.env"
printf 'WATCHTOWER_API_PORT=40108x\nWATCHTOWER_WEB_PORT="40208 "\n' >"$repo/.worktrees/f8/.env"
printf 'export WATCHTOWER_API_PORT = "40301" # api\nWATCHTOWER_WEB_PORT: 40302\r\n' >"$repo/.env"
rm -f "$tmp/node-args"
out=$(PATH="$tmp/bin:$PATH" mw NAME=forms 2>&1); rc=$?
args=" $(cat "$tmp/node-args" 2>/dev/null) "
avoided() { [[ $args == *" $1 "* ]]; }
check "port forms: the run passes" '[ $rc -eq 0 ]'
check "export KEY=port: the API and web ports are avoided" 'avoided 40101 && avoided 40201'
check "KEY=\"port\": the API and web ports are avoided" 'avoided 40102 && avoided 40202'
check "KEY='port': the API and web ports are avoided" 'avoided 40103 && avoided 40203'
check "spaces at the start and around =: the API and web ports are avoided" 'avoided 40104 && avoided 40204'
check "KEY: port: the API and web ports are avoided" 'avoided 40105 && avoided 40205'
check "KEY=port # comment: the API and web ports are avoided" 'avoided 40106 && avoided 40206'
check "KEY=port and a CR: the API and web ports are avoided" 'avoided 40107 && avoided 40207'
check "KEY=port and trailing spaces: the API and web ports are avoided" 'avoided 40109 && avoided 40209'
check "a port that is not only digits after the parse is not avoided" \
  '! [[ $args == *4010[8]* || $args == *4020[8]* ]]'
check "the primary .env: export, spaces, quotes, a comment and : are read" 'avoided 40301 && avoided 40302'
rm -rf "$repo/.worktrees/f"[1-9] "$repo/.env"

# A worktree .env that is not readable gives no ports, and the script reads the .env files after
# it. The unreadable file is the first of the two in the order of find. root reads a file with
# mode 000, so the check is skipped for root.
if [ "$(id -u)" -eq 0 ]; then
  echo "skip a worktree .env that is not readable: root reads a file with mode 000"
else
  mkdir -p "$repo/.worktrees/u1" "$repo/.worktrees/u2"
  : >"$repo/.worktrees/u1/.env"
  : >"$repo/.worktrees/u2/.env"
  mapfile -t uenv < <(cd "$repo" && find -H .worktrees -path '*/u[12]/.env' -type f)
  printf 'WATCHTOWER_API_PORT=40401\nWATCHTOWER_WEB_PORT=40501\n' >"$repo/${uenv[0]}"
  printf 'WATCHTOWER_API_PORT=40402\nWATCHTOWER_WEB_PORT=40502\n' >"$repo/${uenv[1]}"
  chmod 000 "$repo/${uenv[0]}"
  rm -f "$tmp/node-args"
  out=$(PATH="$tmp/bin:$PATH" mw NAME=unread 2>&1); rc=$?
  args=" $(cat "$tmp/node-args" 2>/dev/null) "
  check "a worktree .env that is not readable: the run passes, and the ports of the next .env are avoided" \
    '[ $rc -eq 0 ] && avoided 40402 && avoided 40502'
  chmod 644 "$repo/${uenv[0]}"
  rm -rf "$repo/.worktrees/u1" "$repo/.worktrees/u2"
fi

# Each form of the COMPOSE_PROJECT_NAME line in the main checkout gives the prefix x.
n=0
for line in 'export COMPOSE_PROJECT_NAME=x' 'COMPOSE_PROJECT_NAME="x"' "COMPOSE_PROJECT_NAME='x'" \
  '  COMPOSE_PROJECT_NAME = x' 'COMPOSE_PROJECT_NAME: x' 'COMPOSE_PROJECT_NAME=x # project' \
  $'COMPOSE_PROJECT_NAME=x\r'; do
  n=$((n + 1))
  printf 'COMPOSE_PROJECT_NAME=old\n%s\n' "$line" >"$tmp/runner/.env"
  out=$(cd "$tmp/runner" && make --no-print-directory worktree NAME=p$n 2>&1); rc=$?
  check "the project line [${line%$'\r'}$([[ $line == *$'\r' ]] && echo ' and a CR')]: the project is x-<name>" \
    '[ $rc -eq 0 ] && [ "$(env_of "$tmp/runner/.worktrees/p$n" COMPOSE_PROJECT_NAME)" = x-p$n ]'
done
# A ' #' in the quotes is part of the value, not a comment. The space and the # each become '-'.
printf 'COMPOSE_PROJECT_NAME=old\nCOMPOSE_PROJECT_NAME="x #y"\n' >"$tmp/runner/.env"
out=$(cd "$tmp/runner" && make --no-print-directory worktree NAME=hash 2>&1); rc=$?
check "the project line [COMPOSE_PROJECT_NAME=\"x #y\"]: the # in the quotes stays" \
  '[ $rc -eq 0 ] && [ "$(env_of "$tmp/runner/.worktrees/hash" COMPOSE_PROJECT_NAME)" = x--y-hash ]'
# An empty last line of the key with no final newline wins: the project is watchtower-<name>, not x-<name>.
printf 'COMPOSE_PROJECT_NAME=x\nCOMPOSE_PROJECT_NAME=' >"$tmp/runner/.env"
out=$(cd "$tmp/runner" && make --no-print-directory worktree NAME=emptylast 2>&1); rc=$?
check "COMPOSE_PROJECT_NAME=x, then COMPOSE_PROJECT_NAME= with no final newline: the project is watchtower-<name>" \
  '[ $rc -eq 0 ] && [ "$(env_of "$tmp/runner/.worktrees/emptylast" COMPOSE_PROJECT_NAME)" = watchtower-emptylast ]'
printf 'WATCHTOWER_TOKEN=secret\n' >"$tmp/runner/.env"
out=$(cd "$tmp/runner" && make --no-print-directory worktree NAME=noproject 2>&1); rc=$?
check "a .env with no COMPOSE_PROJECT_NAME: the project is watchtower-<name>" \
  '[ $rc -eq 0 ] && [ "$(env_of "$tmp/runner/.worktrees/noproject" COMPOSE_PROJECT_NAME)" = watchtower-noproject ]'

# The copied .env: each line of the three keys that env_of reads goes, and one plain line of each
# key is appended. The other lines stay.
printf 'export COMPOSE_PROJECT_NAME=x\n  WATCHTOWER_API_PORT = 8100\nWATCHTOWER_WEB_PORT: 4800\nexport  WATCHTOWER_API_PORT:8101\nWATCHTOWER_TOKEN=secret\n' >"$tmp/runner/.env"
out=$(cd "$tmp/runner" && make --no-print-directory worktree NAME=copied 2>&1); rc=$?
cwt="$tmp/runner/.worktrees/copied"
one_plain() {
  [ "$(grep -cE "^[[:space:]]*(export[[:space:]]+)?$1[[:space:]]*[=:]" "$cwt/.env")" -eq 1 ] &&
    [ "$(grep -c "^$1=" "$cwt/.env")" -eq 1 ]
}
check "a copied .env with export, spaces and : lines: one line of each key, and it is plain" \
  '[ $rc -eq 0 ] && one_plain COMPOSE_PROJECT_NAME && one_plain WATCHTOWER_API_PORT && one_plain WATCHTOWER_WEB_PORT'
check "a copied .env: the appended values, and the other lines stay" \
  '[ "$(env_of "$cwt" COMPOSE_PROJECT_NAME)" = x-copied ] && [ "$(env_of "$cwt" WATCHTOWER_API_PORT)" -gt 0 ] &&
   [ "$(env_of "$cwt" WATCHTOWER_API_PORT)" != 8101 ] && [ "$(env_of "$cwt" WATCHTOWER_WEB_PORT)" != 4800 ] &&
   [ "$(env_of "$cwt" WATCHTOWER_TOKEN)" = secret ]'

# A failed run removes the worktree and the new branch, so the next run starts again.
printf '#!/bin/sh\nexit 1\n' >"$tmp/bin/pnpm"
chmod +x "$tmp/bin/pnpm"
out=$(PATH="$tmp/bin:$PATH" WORKTREE_SKIP_INSTALL= mw NAME=broken 2>&1); rc=$?
check "a failed install: exit 1, no worktree, no branch" \
  '[ $rc -ne 0 ] && [ ! -e "$repo/.worktrees/broken" ] && ! git -C "$repo" show-ref --verify --quiet refs/heads/broken && ! git -C "$repo" worktree list | grep -q broken'
out=$(mw NAME=broken 2>&1); rc=$?
check "the next run after a failure makes the worktree with its own project" \
  '[ $rc -eq 0 ] && [[ $out != *"no change"* ]] && [ "$(env_of "$repo/.worktrees/broken" COMPOSE_PROJECT_NAME)" = watchtower-broken ]'
# A SIGHUP after the run began to exit on its own, before the undo ignores the signals: bash runs
# the trap of HUP in the EXIT trap. A DEBUG trap from BASH_ENV sends the HUP as the undo starts.
cat >"$tmp/hup-at-undo" <<'ENV'
set -T
trap '[[ $0 == *scripts/worktree && ${FUNCNAME[0]:-} == undo && -z ${hup_sent:-} ]] && { hup_sent=1; kill -HUP $$; }' DEBUG
ENV
out=$(PATH="$tmp/bin:$PATH" WORKTREE_SKIP_INSTALL= BASH_ENV="$tmp/hup-at-undo" mw NAME=exithup 2>&1); rc=$?
check "a failed install and a SIGHUP as the undo starts: the undo removes the worktree and the branch" \
  '[ $rc -ne 0 ] && [[ $out == *"removing .worktrees/exithup"* ]] && [ ! -e "$repo/.worktrees/exithup" ] && ! git -C "$repo" show-ref --verify --quiet refs/heads/exithup && [ ! -e "$repo/.git/watchtower-worktree-making/exithup" ]'
# lockchain: the count of the processes that hold a lock fd of make worktree, from the caller up
# 5 parents. Only the script must hold it: a subshell of $(...) that keeps it is a second one.
cat >"$tmp/lockchain" <<'STUB'
#!/bin/sh
n=0; p=$PPID
for _ in 1 2 3 4 5; do
  ls -l "/proc/$p/fd" 2>/dev/null | grep -q 'watchtower-worktree-making/.*@lock' && n=$((n + 1))
  p=$(awk '/^PPid:/ { print $2 }' "/proc/$p/status" 2>/dev/null)
  [ -n "$p" ] && [ "$p" -gt 1 ] || break
done
echo "$n"
STUB
chmod +x "$tmp/lockchain"
# The undo continues when git worktree prune fails, or remove and prune both fail, and still
# deletes the branch that it made. A git wrapper makes the named worktree commands fail.
mkdir -p "$tmp/gitbin"
real_git=$(command -v git)
cat >"$tmp/gitbin/git" <<STUB
#!/bin/sh
case "\$1" in
  # GIT_STUB_FETCH_LOG=<file>: each fetch writes a line in the file. GIT_STUB_FETCH=fail writes
  # a message on two lines to stderr and exits 1, =silent exits 1 with no message, =output
  # writes a line to stderr and succeeds. GIT_STUB_HANG_FETCH=1 hangs, after the message of fail.
  fetch)
    [ -z "\${GIT_STUB_FETCH_LOG:-}" ] || echo fetch >>"\$GIT_STUB_FETCH_LOG"
    case "\${GIT_STUB_FETCH:-}" in
      fail) printf 'fatal: unable to access origin\\n  Could not resolve host\\n' >&2
        [ -n "\${GIT_STUB_HANG_FETCH:-}" ] || exit 1 ;;
      silent) exit 1 ;;
      output) echo 'remote: fetch note' >&2; exit 0 ;;
    esac
    [ -n "\${GIT_STUB_HANG_FETCH:-}" ] && exec sleep 30 ;;
  worktree) case " \${GIT_STUB_FAIL:-} " in *" \$2 "*) exit 1 ;; esac ;;
esac
# git -C <worktree> merge: GIT_STUB_MERGE=dirty changes a tracked file and fails with a message
# on two lines, as an I/O error in the middle of the checkout. GIT_STUB_MERGE=silent fails with
# no message. GIT_STUB_MERGE=write writes the files of GIT_STUB_WRITE (paths in the worktree)
# and fails with a message. GIT_STUB_FAIL=reset makes git -C <worktree> reset fail.
if [ "\$1" = -C ]; then
  case "\$3 \${GIT_STUB_MERGE:-}" in
    "merge write")
      for f in \${GIT_STUB_WRITE:-}; do mkdir -p "\$2/\$(dirname "\$f")" && echo stub >"\$2/\$f"; done
      echo 'error: unable to write file' >&2; exit 1 ;;
    "merge dirty") echo changed >>"\$2/.gitignore"; printf 'error: unable to write file\\n  x.txt\\n' >&2; exit 1 ;;
    "merge silent") exit 1 ;;
    "merge fds") "$tmp/lockchain" >"\$GIT_STUB_FDS" ;;
  esac
  case "\$3 \${GIT_STUB_FAIL:-}" in "reset reset") exit 1 ;; esac
fi
exec "$real_git" "\$@"
STUB
chmod +x "$tmp/gitbin/git"
out=$(PATH="$tmp/gitbin:$tmp/bin:$PATH" GIT_STUB_FAIL=prune WORKTREE_SKIP_INSTALL= mw NAME=noprune 2>&1); rc=$?
check "a failed install and a failed prune: no worktree, no branch" \
  '[ $rc -ne 0 ] && [ ! -e "$repo/.worktrees/noprune" ] && ! git -C "$repo" show-ref --verify --quiet refs/heads/noprune'
out=$(PATH="$tmp/gitbin:$tmp/bin:$PATH" GIT_STUB_FAIL="remove prune" WORKTREE_SKIP_INSTALL= mw NAME=noremove 2>&1); rc=$?
check "a failed install, a failed remove and a failed prune: no worktree, no branch" \
  '[ $rc -ne 0 ] && [ ! -e "$repo/.worktrees/noremove" ] && ! git -C "$repo" show-ref --verify --quiet refs/heads/noremove'
git -C "$repo" worktree prune

# A local branch one commit behind origin/<name>, for the fast-forward cases with the wrapper.
# The origin commit adds <name>.txt. With "modify" as the second argument, it only changes
# .gitignore.
behind_branch() {
  git -C "$repo" branch "$1" main
  git -C "$repo" push -q origin "$1" 2>/dev/null
  git -C "$tmp/up" fetch -q origin
  git -C "$tmp/up" checkout -q -B "$1" "origin/$1"
  if [ "${2:-}" = modify ]; then
    echo "$1" >>"$tmp/up/.gitignore"
  else
    echo "$1" >"$tmp/up/$1.txt"
  fi
  git -C "$tmp/up" add -A
  git -C "$tmp/up" commit -qm "$1 on origin"
  git -C "$tmp/up" push -q origin "$1" 2>/dev/null
}
# A merge that fails in the middle and leaves a tracked file changed: the reset cleans it.
behind_branch ff-dirty
dirty_tip=$(git -C "$repo" rev-parse ff-dirty)
out=$(PATH="$tmp/gitbin:$PATH" GIT_STUB_MERGE=dirty mw NAME=ff-dirty 2>&1); rc=$?
wd="$repo/.worktrees/ff-dirty"
check "a fast-forward that fails in the middle: exit 0, the reason on one line, a clean worktree on the local tip" \
  '[ $rc -eq 0 ] && [[ $out == *"WARN: the fast-forward of ff-dirty to origin/ff-dirty failed (error: unable to write file x.txt); the worktree uses the local branch."* ]] && [ "$(git -C "$wd" rev-parse HEAD)" = "$dirty_tip" ] && [ -z "$(git -C "$wd" status --porcelain --untracked-files=no)" ] && [ "$(printf "%s\n" "$out" | tail -1)" = "WORKTREE=$wd" ]'
# git prints no reason: the WARN has no parentheses.
behind_branch ff-silent
out=$(PATH="$tmp/gitbin:$PATH" GIT_STUB_MERGE=silent mw NAME=ff-silent 2>&1); rc=$?
check "a fast-forward that fails with no message: exit 0, a WARN with no parentheses" \
  '[ $rc -eq 0 ] && [[ $out == *"WARN: the fast-forward of ff-silent to origin/ff-silent failed; the worktree uses the local branch."* ]]'
# The subshell of the fast-forward does not keep the lock fds: only the script holds a lock fd.
behind_branch ff-fds
out=$(PATH="$tmp/gitbin:$PATH" GIT_STUB_MERGE=fds GIT_STUB_FDS="$tmp/ff-fds" mw NAME=ff-fds 2>&1); rc=$?
check "the fast-forward: only the script holds a lock fd, not the subshell of the merge" \
  '[ $rc -eq 0 ] && [[ $out == *"fast-forwarded ff-fds"* ]] && [ "$(cat "$tmp/ff-fds")" = 1 ]'
# The reset after the failed fast-forward fails: the run fails, the undo removes the worktree,
# and the local branch stays.
behind_branch ff-noreset
noreset_tip=$(git -C "$repo" rev-parse ff-noreset)
out=$(PATH="$tmp/gitbin:$PATH" GIT_STUB_MERGE=dirty GIT_STUB_FAIL=reset mw NAME=ff-noreset 2>&1); rc=$?
check "a failed fast-forward and a failed reset: exit 1, a message, no worktree, the local branch stays" \
  '[ $rc -ne 0 ] && [[ $out == *"worktree] Error 1"* ]] && [[ $out == *"scripts/worktree: the fast-forward of ff-noreset to origin/ff-noreset failed (error: unable to write file x.txt), and the reset of"* ]] && [[ $out != *WORKTREE=* ]] && [[ $out != *"WARN: the fast-forward"* ]] && [ ! -e "$repo/.worktrees/ff-noreset" ] && [ "$(git -C "$repo" rev-parse ff-noreset)" = "$noreset_tip" ]'
# The same, when the origin commits add no file.
behind_branch ff-noreset-modify modify
nrm_tip=$(git -C "$repo" rev-parse ff-noreset-modify)
out=$(PATH="$tmp/gitbin:$PATH" GIT_STUB_MERGE=dirty GIT_STUB_FAIL=reset mw NAME=ff-noreset-modify 2>&1); rc=$?
check "a failed fast-forward and a failed reset, origin adds no file: exit 1, no worktree, the local branch stays" \
  '[ $rc -ne 0 ] && [[ $out == *"and the reset of"* ]] && [ ! -e "$repo/.worktrees/ff-noreset-modify" ] && [ "$(git -C "$repo" rev-parse ff-noreset-modify)" = "$nrm_tip" ]'
git -C "$repo" worktree prune
# A real merge that fails in the middle of the checkout: origin adds a.txt, d/new.txt,
# e/f/x.txt, k/x.txt and the submodule sub. A post-checkout hook makes the empty directory k,
# and makes the directory d read-only. git writes a.txt, e/f/x.txt, k/x.txt and the empty
# directory sub, but cannot write d/new.txt. The script removes them and the directories e/f and
# e that the merge made. It keeps d and k. No file of the origin commit stays as an untracked
# file. chmod has no effect for root, so root skips the check.
if [ "$(id -u)" -eq 0 ]; then
  echo "skip a fast-forward that fails in the middle with real git: root ignores chmod"
else
  git -C "$repo" branch ff-partial main
  git -C "$repo" push -q origin ff-partial 2>/dev/null
  git -C "$tmp/up" fetch -q origin
  git -C "$tmp/up" checkout -q -B ff-partial origin/ff-partial
  mkdir -p "$tmp/up/d" "$tmp/up/e/f" "$tmp/up/k"
  echo a >"$tmp/up/a.txt"; echo new >"$tmp/up/d/new.txt"; echo x >"$tmp/up/e/f/x.txt"; echo x >"$tmp/up/k/x.txt"
  git -C "$tmp/up" add a.txt d/new.txt e/f/x.txt k/x.txt
  git -C "$tmp/up" update-index --add --cacheinfo "160000,$(git -C "$repo" rev-parse main),sub"
  git -C "$tmp/up" commit -qm "ff-partial on origin"
  git -C "$tmp/up" push -q origin ff-partial 2>/dev/null
  partial_tip=$(git -C "$repo" rev-parse ff-partial)
  mkdir -p "$tmp/hooks-ro"
  printf '#!/bin/sh\nmkdir -p d k && chmod a-w d\n' >"$tmp/hooks-ro/post-checkout"
  chmod +x "$tmp/hooks-ro/post-checkout"
  out=$(GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0="$tmp/hooks-ro" mw NAME=ff-partial 2>&1); rc=$?
  wp="$repo/.worktrees/ff-partial"
  check "a real fast-forward that fails in the middle: exit 0, a warning, the local tip, no untracked file of origin, the directories of the hook stay" \
    '[ $rc -eq 0 ] && [[ $out == *"WARN: the fast-forward of ff-partial to origin/ff-partial failed ("*"d/new.txt"* ]] && [ "$(git -C "$wp" rev-parse HEAD)" = "$partial_tip" ] && [ -z "$(git -C "$wp" status --porcelain)" ] && [ ! -e "$wp/a.txt" ] && [ ! -e "$wp/e" ] && [ ! -e "$wp/sub" ] && [ -d "$wp/d" ] && [ ! -e "$wp/k/x.txt" ] && [ -d "$wp/k" ]'
  chmod u+w "$wp/d"
fi
# A merge that fails in the middle, with the wrapper, for each user: origin adds w.txt, n/m/x.txt,
# n/y.txt and z.txt. The wrapper writes w.txt and n/m/x.txt. The script removes them and the
# directories n/m and n.
git -C "$repo" branch ff-write main
git -C "$repo" push -q origin ff-write 2>/dev/null
git -C "$tmp/up" fetch -q origin
git -C "$tmp/up" checkout -q -B ff-write origin/ff-write
mkdir -p "$tmp/up/n/m"
echo w >"$tmp/up/w.txt"; echo x >"$tmp/up/n/m/x.txt"; echo y >"$tmp/up/n/y.txt"; echo z >"$tmp/up/z.txt"
git -C "$tmp/up" add w.txt n z.txt
git -C "$tmp/up" commit -qm "ff-write on origin"
git -C "$tmp/up" push -q origin ff-write 2>/dev/null
write_tip=$(git -C "$repo" rev-parse ff-write)
out=$(PATH="$tmp/gitbin:$PATH" GIT_STUB_MERGE=write GIT_STUB_WRITE="w.txt n/m/x.txt" mw NAME=ff-write 2>&1); rc=$?
ww="$repo/.worktrees/ff-write"
check "a fast-forward that fails in the middle, with the wrapper: exit 0, a warning, the local tip, no untracked file of origin, no new directory" \
  '[ $rc -eq 0 ] && [[ $out == *"WARN: the fast-forward of ff-write to origin/ff-write failed (error: unable to write file); the worktree uses the local branch."* ]] && [ "$(git -C "$ww" rev-parse HEAD)" = "$write_tip" ] && [ -z "$(git -C "$ww" status --porcelain)" ] && [ ! -e "$ww/w.txt" ] && [ ! -e "$ww/n" ]'
# The removal of a file of origin fails: the run fails, the undo removes the worktree, and the
# local branch stays. An rm wrapper fails for a path that ends with /$RM_STUB_FAIL.
mkdir -p "$tmp/rmbin"
printf '#!/bin/sh\nfor a; do case "$a" in */"$RM_STUB_FAIL") exit 1 ;; esac; done\nexec %s "$@"\n' "$(command -v rm)" >"$tmp/rmbin/rm"
chmod +x "$tmp/rmbin/rm"
behind_branch ff-norm
norm_tip=$(git -C "$repo" rev-parse ff-norm)
out=$(PATH="$tmp/rmbin:$tmp/gitbin:$PATH" RM_STUB_FAIL=ff-norm.txt GIT_STUB_MERGE=write GIT_STUB_WRITE=ff-norm.txt mw NAME=ff-norm 2>&1); rc=$?
check "a failed fast-forward and a failed removal: exit 1, a message, no worktree, the local branch stays" \
  '[ $rc -ne 0 ] && [[ $out == *"scripts/worktree: the fast-forward of ff-norm to origin/ff-norm failed (error: unable to write file), and the removal of ff-norm.txt from .worktrees/ff-norm failed."* ]] && [[ $out != *WORKTREE=* ]] && [[ $out != *"WARN: the fast-forward"* ]] && [ ! -e "$repo/.worktrees/ff-norm" ] && [ "$(git -C "$repo" rev-parse ff-norm)" = "$norm_tip" ]'
git -C "$repo" worktree prune
# The local tip has the symlink lnk to a directory out of the worktree. Origin replaces lnk with
# the directory lnk and the file lnk/f. The wrapper writes lnk/f through the symlink. The script
# does not remove the file out of the worktree.
mkdir -p "$tmp/link-target"
git -C "$repo" branch ff-link main
git -C "$repo" worktree add -q "$tmp/scratch" ff-link
ln -s "$tmp/link-target" "$tmp/scratch/lnk"
git -C "$tmp/scratch" add lnk
git -C "$tmp/scratch" commit -qm "the symlink lnk"
git -C "$tmp/scratch" push -q origin ff-link 2>/dev/null
git -C "$repo" worktree remove "$tmp/scratch"
git -C "$tmp/up" fetch -q origin
git -C "$tmp/up" checkout -q -B ff-link origin/ff-link
git -C "$tmp/up" rm -q lnk
mkdir "$tmp/up/lnk"; echo f >"$tmp/up/lnk/f"
git -C "$tmp/up" add lnk/f
git -C "$tmp/up" commit -qm "ff-link on origin"
git -C "$tmp/up" push -q origin ff-link 2>/dev/null
link_tip=$(git -C "$repo" rev-parse ff-link)
out=$(PATH="$tmp/gitbin:$PATH" GIT_STUB_MERGE=write GIT_STUB_WRITE=lnk/f mw NAME=ff-link 2>&1); rc=$?
wl="$repo/.worktrees/ff-link"
check "a failed fast-forward, a parent that is a symlink: the file out of the worktree stays" \
  '[ $rc -eq 0 ] && [[ $out == *"WARN: the fast-forward of ff-link to origin/ff-link failed"* ]] && [ "$(git -C "$wl" rev-parse HEAD)" = "$link_tip" ] && [ -L "$wl/lnk" ] && [ "$(cat "$tmp/link-target/f")" = stub ]'
# A fast-forward that succeeds and has output from git: a post-merge hook prints a marker. The
# script shows the output, with no warning.
behind_branch ff-hook
mkdir -p "$tmp/hooks-pm"
printf '#!/bin/sh\necho post-merge-marker\n' >"$tmp/hooks-pm/post-merge"
chmod +x "$tmp/hooks-pm/post-merge"
out=$(GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0="$tmp/hooks-pm" mw NAME=ff-hook 2>&1); rc=$?
check "a fast-forward with output from git: exit 0, the output is there, no warning" \
  '[ $rc -eq 0 ] && [ "$(git -C "$repo/.worktrees/ff-hook" rev-parse HEAD)" = "$(git -C "$repo" rev-parse origin/ff-hook)" ] && [[ $out == *post-merge-marker* ]] && [[ $out == *fast-forwarded* ]] && [[ $out != *WARN* ]]'

git -C "$repo" branch keep main
out=$(PATH="$tmp/bin:$PATH" WORKTREE_SKIP_INSTALL= mw NAME=keep 2>&1); rc=$?
check "a failed run keeps a branch that it did not make" \
  '[ $rc -ne 0 ] && [ ! -e "$repo/.worktrees/keep" ] && git -C "$repo" show-ref --verify --quiet refs/heads/keep'

# A fetch that hangs: after WORKTREE_FETCH_TIMEOUT seconds the script warns and continues.
start=$SECONDS
out=$(PATH="$tmp/gitbin:$PATH" GIT_STUB_HANG_FETCH=1 WORKTREE_FETCH_TIMEOUT=1 mw NAME=slow 2>&1); rc=$?
check "a fetch that hangs: a warning and the worktree, in less than 15 s" \
  '[ $rc -eq 0 ] && [ -d "$repo/.worktrees/slow" ] && [[ $out == *"WARN: git fetch origin took longer than 1 s; the script uses the refs that it has."* ]] && [ $((SECONDS - start)) -lt 15 ]'
start=$SECONDS
out=$(PATH="$tmp/gitbin:$PATH" GIT_STUB_FETCH=fail GIT_STUB_HANG_FETCH=1 WORKTREE_FETCH_TIMEOUT=1 mw NAME=slow-msg 2>&1); rc=$?
check "a fetch that hangs after a message: the message in the WARN line, in less than 15 s" \
  '[ $rc -eq 0 ] && [ -d "$repo/.worktrees/slow-msg" ] && [[ $out == *"WARN: git fetch origin took longer than 1 s (fatal: unable to access origin Could not resolve host); the script uses the refs that it has."* ]] && [ $((SECONDS - start)) -lt 15 ]'
out=$(PATH="$tmp/gitbin:$PATH" GIT_STUB_FETCH=fail mw NAME=fetch-fail 2>&1); rc=$?
check "a fetch that fails with a message: the reason on one WARN line, no raw git lines" \
  '[ $rc -eq 0 ] && [ -d "$repo/.worktrees/fetch-fail" ] && [[ $out == *"WARN: git fetch origin failed (fatal: unable to access origin Could not resolve host); the script uses the refs that it has."* ]] && ! printf "%s\n" "$out" | grep -v "^WARN:" | grep -q "unable to access\|Could not resolve"'
out=$(PATH="$tmp/gitbin:$PATH" GIT_STUB_FETCH=silent mw NAME=fetch-silent 2>&1); rc=$?
check "a fetch that fails with no message: a WARN with no parentheses" \
  '[ $rc -eq 0 ] && [ -d "$repo/.worktrees/fetch-silent" ] && [[ $out == *"WARN: git fetch origin failed; the script uses the refs that it has."* ]]'
out=$(PATH="$tmp/gitbin:$PATH" GIT_STUB_FETCH=output mw NAME=fetch-output 2>&1); rc=$?
check "a fetch that succeeds with output: the output, raw, and no WARN" \
  '[ $rc -eq 0 ] && [ -d "$repo/.worktrees/fetch-output" ] && printf "%s\n" "$out" | grep -qx "remote: fetch note" && [[ $out != *WARN* ]]'
rm -f "$tmp/fetches"
out=$(PATH="$tmp/gitbin:$PATH" GIT_STUB_FETCH_LOG="$tmp/fetches" TMPDIR="$tmp/none" mw NAME=tmpdir 2>&1); rc=$?
check "no TMPDIR: one git fetch, exit 0 and the worktree" \
  '[ $rc -eq 0 ] && [ -d "$repo/.worktrees/tmpdir" ] && [ "$(cat "$tmp/fetches" 2>/dev/null)" = fetch ]'
rm -f "$tmp/fetches"
out=$(PATH="$tmp/gitbin:$PATH" GIT_STUB_FETCH=fail TMPDIR="$tmp/none" mw NAME=tmpdir-fail 2>&1); rc=$?
check "no TMPDIR, a fetch that fails: exit 0, the worktree, a WARN with no parentheses" \
  '[ $rc -eq 0 ] && [ -d "$repo/.worktrees/tmpdir-fail" ] && [[ $out == *"WARN: git fetch origin failed; the script uses the refs that it has."* ]]'

# WORKTREE_SKIP_FETCH=1: the caller fetched. The script runs no fetch.
# The stderr of the two runs goes to files: a fetch that succeeds with no output adds nothing to
# stderr, also no empty line.
out=$(PATH="$tmp/gitbin:$PATH" GIT_STUB_FETCH_LOG="$tmp/fetches" GIT_STUB_HANG_FETCH=1 WORKTREE_SKIP_FETCH=1 mw NAME=nofetch 2>"$tmp/nofetch.err"); rc=$?
check "WORKTREE_SKIP_FETCH=1: no git fetch, no warning, and the worktree" \
  '[ $rc -eq 0 ] && [ -d "$repo/.worktrees/nofetch" ] && [ ! -e "$tmp/fetches" ] && ! grep -q WARN "$tmp/nofetch.err"'
rm -f "$tmp/fetches"
out=$(PATH="$tmp/gitbin:$PATH" GIT_STUB_FETCH_LOG="$tmp/fetches" mw NAME=withfetch 2>"$tmp/withfetch.err"); rc=$?
check "no WORKTREE_SKIP_FETCH: one git fetch, and the fetch adds nothing to stderr" \
  '[ $rc -eq 0 ] && [ -d "$repo/.worktrees/withfetch" ] && [ "$(cat "$tmp/fetches" 2>/dev/null)" = fetch ] &&
   cmp -s <(sed s/withfetch/NAME/g "$tmp/withfetch.err") <(sed s/nofetch/NAME/g "$tmp/nofetch.err")'
rm -f "$tmp/fetches"
git clone -q "$repo" "$tmp/noorigin" 2>/dev/null
git -C "$tmp/noorigin" remote remove origin
out=$(cd "$tmp/noorigin" && PATH="$tmp/gitbin:$PATH" GIT_STUB_FETCH_LOG="$tmp/fetches" GIT_STUB_FETCH=fail make --no-print-directory worktree NAME=lone BASE=main 2>&1); rc=$?
check "no remote origin: no git fetch, no warning, and the worktree" \
  '[ $rc -eq 0 ] && [ -d "$tmp/noorigin/.worktrees/lone" ] && [ ! -e "$tmp/fetches" ] && [[ $out != *WARN* ]]'

# A quote or a backtick in BRANCH does not go into the shell text of the recipe.
out=$(cd "$repo" && NAME=quoted BRANCH='q"b`x' make --no-print-directory worktree 2>&1); rc=$?
check "a quote and a backtick in BRANCH: exit 0, the branch has that name" \
  '[ $rc -eq 0 ] && [ "$(git -C "$repo/.worktrees/quoted" branch --show-current)" = "q\"b\`x" ]'

# The install lock: one pnpm install at a time. A fake pnpm: store path prints a store in a
# temp dir (or fails with PNPM_STUB_STORE_FAIL=1, or prints a relative path with
# PNPM_STUB_STORE_REL=1), install logs its start and end and waits for
# the gate file (10 s at most).
mkdir -p "$tmp/pnpmbin" "$tmp/pnpm-store/v11"
cat >"$tmp/pnpmbin/pnpm" <<STUB
#!/bin/sh
case "\$1" in
  store)
    [ -n "\${PNPM_STUB_STORE_FAIL:-}" ] && exit 1
    if [ -n "\${PNPM_STUB_STORE_REL:-}" ]; then echo pnpm-store/v11; else echo "$tmp/pnpm-store/v11"; fi ;;
  install)
    echo "start \$(basename "\$PWD")" >>"$tmp/install-log"
    i=0; while [ ! -e "$tmp/install-gate" ] && [ \$i -lt 100 ]; do sleep 0.1; i=\$((i + 1)); done
    sleep 0.2
    echo "end \$(basename "\$PWD")" >>"$tmp/install-log" ;;
esac
STUB
chmod +x "$tmp/pnpmbin/pnpm"
pm() { PATH="$tmp/pnpmbin:$PATH" WORKTREE_SKIP_INSTALL= mw "$@"; }
# wait_for <file> <text>: at most 10 s. Returns 1 when the text is not in the file after 10 s.
wait_for() {
  local i=0
  until grep -qF "$2" "$1" 2>/dev/null; do
    [ $i -lt 100 ] || return 1
    sleep 0.1; i=$((i + 1))
  done
}
# no_signal <case> <file> <text> <pid> <gate> <name>: a signal case fails with one line when
# wait_for runs out of time. The case then sends no signal: the step of the run at the signal is
# not known. It opens the gate and waits for make, 10 s at most, then kills the group. It removes
# the worktree and the branch <name>, so the later cases start clean.
no_signal() {
  echo "FAIL $1: no '$3' in $2 after 10 s, so the case sends no signal"; fails=$((fails + 1))
  touch "$5"
  local i=0
  while kill -0 "$4" 2>/dev/null && [ $i -lt 100 ]; do sleep 0.1; i=$((i + 1)); done
  kill -KILL -- -"$4" 2>/dev/null
  wait "$4" 2>/dev/null
  git -C "$repo" worktree remove --force ".worktrees/$6" >/dev/null 2>&1
  git -C "$repo" worktree prune
  git -C "$repo" branch -D "$6" >/dev/null 2>&1
  rm -f "$repo/.git/watchtower-worktree-making/$6"
}
# The failed installs above have no store path: they left a lock in the common git dir.
rm -f "$repo/.git/worktree-install.lock"
: >"$tmp/install-log"
pm NAME=lock1 >"$tmp/lock1.out" 2>&1 & p1=$!
wait_for "$tmp/install-log" "start lock1"
pm NAME=lock2 >"$tmp/lock2.out" 2>&1 & p2=$!
wait_for "$tmp/lock2.out" "waiting for another pnpm install"
touch "$tmp/install-gate"
wait $p1; rc1=$?
wait $p2; rc2=$?
check "two installs at the same time: both exit 0" \
  '[ $rc1 -eq 0 ] && [ $rc2 -eq 0 ] && [ -d "$repo/.worktrees/lock1" ] && [ -d "$repo/.worktrees/lock2" ]'
check "two installs at the same time: they do not overlap" \
  '[ "$(cat "$tmp/install-log" | tr "\n" " ")" = "start lock1 end lock1 start lock2 end lock2 " ]'
check "two installs at the same time: the second logs one wait line with the lock next to the store" \
  '[ "$(grep -c "waiting for another pnpm install" "$tmp/lock2.out")" -eq 1 ] && grep -qF "(lock $tmp/pnpm-store/worktree-install.lock)" "$tmp/lock2.out" && ! grep -q waiting "$tmp/lock1.out"'
check "the lock file is next to the pnpm store, not in the common git dir" \
  '[ -f "$tmp/pnpm-store/worktree-install.lock" ] && [ ! -e "$repo/.git/worktree-install.lock" ]'
# pnpm store path fails: the lock is in the common git dir, and the install runs.
: >"$tmp/install-log"
out=$(PNPM_STUB_STORE_FAIL=1 pm NAME=lock-nostore 2>&1); rc=$?
check "pnpm store path fails: exit 0, the install runs, the lock is in the common git dir" \
  '[ $rc -eq 0 ] && grep -q "end lock-nostore" "$tmp/install-log" && [ -f "$repo/.git/worktree-install.lock" ]'
# The dir of the store is not writable: the lock is in the common git dir too.
rm -f "$repo/.git/worktree-install.lock" "$tmp/pnpm-store/worktree-install.lock"
chmod a-w "$tmp/pnpm-store"
out=$(pm NAME=lock-ro 2>&1); rc=$?
chmod u+w "$tmp/pnpm-store"
check "the dir of the store is not writable: exit 0, the lock is in the common git dir" \
  '[ $rc -eq 0 ] && grep -q "end lock-ro" "$tmp/install-log" && [ -f "$repo/.git/worktree-install.lock" ] && [ ! -e "$tmp/pnpm-store/worktree-install.lock" ]'
# A failed install: the next install does not wait.
mkdir -p "$tmp/failbin"
printf '#!/bin/sh\n[ "$1" = store ] && echo "%s/pnpm-store/v11" && exit 0\nexit 1\n' "$tmp" >"$tmp/failbin/pnpm"
chmod +x "$tmp/failbin/pnpm"
out=$(PATH="$tmp/failbin:$PATH" WORKTREE_SKIP_INSTALL= mw NAME=lock-fail 2>&1); rc=$?
check "a failed install: exit 1, the line of scripts/worktree names the worktree" \
  '[ $rc -ne 0 ] && grep -qxF "scripts/worktree: pnpm install --frozen-lockfile failed in .worktrees/lock-fail." <<<"$out"'
out=$(pm NAME=lock-after-fail 2>&1); rc=$?
check "a failed install: the next install does not wait" '[ $rc -eq 0 ] && [[ $out != *"waiting for another pnpm install"* ]]'
# A failed install, then the undo cannot remove the worktree: git worktree remove and rm -rf fail.
# The worktree stays registered, so the undo keeps its branch: else the next make worktree finds
# the worktree on a branch with no commits and changes nothing. A git and an rm on PATH fail on
# the worktree.
mkdir -p "$tmp/norm"
cat >"$tmp/norm/git" <<STUB
#!/bin/bash
[ "\$1 \$2" = "worktree remove" ] && exit 1
exec "$real_git" "\$@"
STUB
cat >"$tmp/norm/rm" <<STUB
#!/bin/sh
[ "\$1" = -rf ] && [ "\$2" = .worktrees/norm ] && exit 1
exec "$(command -v rm)" "\$@"
STUB
chmod +x "$tmp/norm/git" "$tmp/norm/rm"
out=$(PATH="$tmp/norm:$tmp/failbin:$PATH" WORKTREE_SKIP_INSTALL= mw NAME=norm 2>&1); rc=$?
check "a failed install, a failed remove of the worktree and a failed rm: exit 1, a WARN that names the worktree, the branch stays" \
  '[ $rc -ne 0 ] && [[ $out == *"WARN: .worktrees/norm is not removed, and the branch norm is not deleted."* ]] && [ "$(git -C "$repo/.worktrees/norm" symbolic-ref HEAD 2>/dev/null)" = refs/heads/norm ] && git -C "$repo" show-ref --verify --quiet refs/heads/norm && [[ $out != *"deleted the branch norm"* ]]'
git -C "$repo" worktree remove --force .worktrees/norm 2>/dev/null
git -C "$repo" branch -D norm >/dev/null 2>&1
# pnpm does not get the lock fd. A fake pnpm install starts a stray process that stays after
# pnpm exits. The stray writes its own fds to a file, writes a line to a fifo, then execs a
# sleep. exec only closes fds, so the sleep holds no fd that the file does not show. The fake
# pnpm reads the fifo, 10 s at most, and then exits 0. When the stray does not write the line in
# 10 s, the fake pnpm exits 1. The stray must not hold the lock.
mkdir -p "$tmp/straybin"
cat >"$tmp/straybin/pnpm" <<STUB
#!/bin/sh
case "\$1" in
  store) echo "$tmp/pnpm-store/v11" ;;
  install)
    sh -c 'ls -l /proc/\$\$/fd >"\$1" 2>&1; echo ready >"\$2"; exec sleep 60' stray \\
      "$tmp/stray.fds" "$tmp/stray.fifo" >/dev/null 2>&1 </dev/null &
    echo \$! >"$tmp/stray.pid"
    timeout 10 head -n 1 "$tmp/stray.fifo" >/dev/null || exit 1
    exit 0 ;;
esac
STUB
chmod +x "$tmp/straybin/pnpm"
rm -f "$tmp/stray.fds" "$tmp/stray.fifo"
mkfifo "$tmp/stray.fifo"
out=$(PATH="$tmp/straybin:$PATH" WORKTREE_SKIP_INSTALL= mw NAME=lock-stray 2>&1); rc=$?
stray=$(cat "$tmp/stray.pid" 2>/dev/null)
check "a process that pnpm leaves running: exit 0, the process does not have the lock fd" \
  '[ $rc -eq 0 ] && grep -q -- " -> " "$tmp/stray.fds" && ! grep -q worktree-install.lock "$tmp/stray.fds"'
check "a process that pnpm leaves running: the process does not have the lock fd of make worktree" \
  '[ $rc -eq 0 ] && grep -q -- " -> " "$tmp/stray.fds" && ! grep -q watchtower-worktree-making "$tmp/stray.fds"'
out=$(pm NAME=lock-after-stray 2>&1); rc=$?
check "a process that pnpm leaves running: the next install does not wait" \
  '[ $rc -eq 0 ] && [[ $out != *"waiting for another pnpm install"* ]]'
[ -n "$stray" ] && kill "$stray" 2>/dev/null
# The subshell of the bundle export does not keep the lock fds. A fake bundle export runs
# lockchain: only the script holds a lock fd.
mkdir -p "$tmp/fdsrc/packages/api/node_modules/.bin" "$tmp/fdsrc/packages/api/src"
: >"$tmp/fdsrc/packages/api/src/bundle-export.ts"
printf '#!/bin/sh\nexec "%s/lockchain"\n' "$tmp" >"$tmp/fdsrc/packages/api/node_modules/.bin/tsx"
chmod +x "$tmp/fdsrc/packages/api/node_modules/.bin/tsx"
out=$(WORKTREE_BUNDLE_SRC="$tmp/fdsrc" mw NAME=bundle-fds 2>&1); rc=$?
check "the bundle export: only the script holds a lock fd, not the subshell of the export" \
  '[ $rc -eq 0 ] && [[ $out == *"    1 from the primary api"* ]]'

# scripts/install-deps and make install, on their own.
deps() { (cd "$1" && PATH="$tmp/pnpmbin:$PATH" "$repo/scripts/install-deps" "${@:2}"); }
rm -f "$repo/.git/worktree-install.lock" "$tmp/install-gate"
: >"$tmp/install-log"
out=$(touch "$tmp/install-gate"; cd "$repo/.worktrees/lock1" && PATH="$tmp/pnpmbin:$PATH" make --no-print-directory install RUNNER_PACKAGE=true 2>&1); rc=$?
check "make install: exit 0, pnpm install in the checkout of the Makefile, no wait" \
  '[ $rc -eq 0 ] && [ "$(cat "$tmp/install-log" | tr "\n" " ")" = "start lock1 end lock1 " ] && [[ $out != *waiting* ]]'
mkdir -p "$tmp/pack"
out=$(cd "$repo/.worktrees/lock1" && PATH="$tmp/pnpmbin:$PATH" make --no-print-directory install RUNNER_PACKAGE="sh $src/test/stub-pack.sh $tmp/pack" 2>&1); rc=$?
check "make install packs the runner package" '[ $rc -eq 0 ] && [ "$(cat "$tmp/pack/pack")" = pack ]'
out=$(cd "$repo/.worktrees/lock1" && PATH="$tmp/pnpmbin:$PATH" make --no-print-directory install RUNNER_PACKAGE=false 2>&1); rc=$?
check "make install goes on after a failed pack of the runner package, with a warning" \
  '[ $rc -eq 0 ] && [[ $out == *"runner-package: warning, the pack failed"* ]]'
: >"$tmp/install-log"
out=$(deps "$repo/.worktrees/lock1/scripts" 2>&1); rc=$?
check "install-deps with no DIR: the top level of the current checkout" \
  '[ $rc -eq 0 ] && [ "$(cat "$tmp/install-log" | tr "\n" " ")" = "start lock1 end lock1 " ]'
# install-deps in a worktree and make worktree at the same time, in each order.
rm -f "$tmp/install-gate"
: >"$tmp/install-log"
deps "$repo/.worktrees/lock1" >"$tmp/id1.out" 2>&1 & p1=$!
wait_for "$tmp/install-log" "start lock1"
pm NAME=lock3 >"$tmp/lock3.out" 2>&1 & p2=$!
wait_for "$tmp/lock3.out" "waiting for another pnpm install"
touch "$tmp/install-gate"
wait $p1; rc1=$?
wait $p2; rc2=$?
check "install-deps, then make worktree: both exit 0, no overlap, make worktree logs one wait line" \
  '[ $rc1 -eq 0 ] && [ $rc2 -eq 0 ] && [ "$(cat "$tmp/install-log" | tr "\n" " ")" = "start lock1 end lock1 start lock3 end lock3 " ] && [ "$(grep -c "waiting for another pnpm install" "$tmp/lock3.out")" -eq 1 ] && ! grep -q waiting "$tmp/id1.out"'
rm -f "$tmp/install-gate"
: >"$tmp/install-log"
pm NAME=lock4 >"$tmp/lock4.out" 2>&1 & p1=$!
wait_for "$tmp/install-log" "start lock4"
deps "$repo/.worktrees/lock1" >"$tmp/id2.out" 2>&1 & p2=$!
wait_for "$tmp/id2.out" "waiting for another pnpm install"
touch "$tmp/install-gate"
wait $p1; rc1=$?
wait $p2; rc2=$?
check "make worktree, then install-deps: both exit 0, no overlap, install-deps logs one wait line with the lock" \
  '[ $rc1 -eq 0 ] && [ $rc2 -eq 0 ] && [ "$(cat "$tmp/install-log" | tr "\n" " ")" = "start lock4 end lock4 start lock1 end lock1 " ] && [ "$(grep -c "^==> pnpm install: waiting for another pnpm install to finish (lock $tmp/pnpm-store/worktree-install.lock)$" "$tmp/id2.out")" -eq 1 ] && ! grep -q waiting "$tmp/lock4.out"'
# The fallback lock.
rm -f "$repo/.git/worktree-install.lock"
: >"$tmp/install-log"
out=$(PNPM_STUB_STORE_FAIL=1 deps "$repo/.worktrees/lock1" 2>&1); rc=$?
check "install-deps, pnpm store path fails: exit 0, the lock is in the common git dir" \
  '[ $rc -eq 0 ] && grep -q "end lock1" "$tmp/install-log" && [ -f "$repo/.git/worktree-install.lock" ]'
rm -f "$repo/.git/worktree-install.lock" "$tmp/pnpm-store/worktree-install.lock"
chmod a-w "$tmp/pnpm-store"
out=$(deps "$repo/.worktrees/lock1" 2>&1); rc=$?
chmod u+w "$tmp/pnpm-store"
check "install-deps, the dir of the store is not writable: exit 0, the lock is in the common git dir" \
  '[ $rc -eq 0 ] && [ -f "$repo/.git/worktree-install.lock" ] && [ ! -e "$tmp/pnpm-store/worktree-install.lock" ]'
rm -f "$repo/.git/worktree-install.lock"
: >"$tmp/install-log"
out=$(PNPM_STUB_STORE_REL=1 deps "$repo/.worktrees/lock1" 2>&1); rc=$?
check "install-deps, pnpm store path gives a relative path: exit 0, the lock is in the common git dir" \
  '[ $rc -eq 0 ] && grep -q "end lock1" "$tmp/install-log" && [ -f "$repo/.git/worktree-install.lock" ] && [ ! -e "$repo/.worktrees/lock1/worktree-install.lock" ] && [ ! -e "$repo/.worktrees/lock1/pnpm-store" ]'
# The dir of the store is writable but not readable. chmod has no effect for root, so root
# skips the check.
rm -f "$repo/.git/worktree-install.lock" "$tmp/pnpm-store/worktree-install.lock"
chmod a-r "$tmp/pnpm-store"
out=$(deps "$repo/.worktrees/lock1" 2>&1); rc=$?
chmod u+r "$tmp/pnpm-store"
if [ "$(id -u)" -eq 0 ]; then
  echo "skip install-deps, the dir of the store is not readable: root ignores chmod"
else
  check "install-deps, the dir of the store is not readable: exit 0, the lock is in the common git dir" \
    '[ $rc -eq 0 ] && [ -f "$repo/.git/worktree-install.lock" ] && [ ! -e "$tmp/pnpm-store/worktree-install.lock" ]'
fi
# The fallback lock is not writable: exit 1, no install. chmod has no effect for root, so root
# skips the check.
chmod a-w "$tmp/pnpm-store" "$repo/.git/worktree-install.lock"
: >"$tmp/install-log"
out=$(deps "$repo/.worktrees/lock1" 2>&1); rc=$?
chmod u+w "$tmp/pnpm-store" "$repo/.git/worktree-install.lock"
if [ "$(id -u)" -eq 0 ]; then
  echo "skip install-deps, the fallback lock is not writable: root ignores chmod"
else
  check "install-deps, the fallback lock is not writable: exit 1, a message, no install" \
    '[ $rc -ne 0 ] && grep -qxF "scripts/install-deps: cannot write the install lock $repo/.git/worktree-install.lock." <<<"$out" && [ ! -s "$tmp/install-log" ]'
fi
# A failed install: exit 1 with the message, and the lock is free.
out=$(cd "$repo/.worktrees/lock1" && PATH="$tmp/failbin:$PATH" "$repo/scripts/install-deps" 2>&1); rc=$?
check "install-deps, a failed install: exit 1, the message names the dir" \
  '[ $rc -ne 0 ] && grep -qxF "scripts/install-deps: pnpm install --frozen-lockfile failed in $repo/.worktrees/lock1." <<<"$out"'
out=$(deps "$repo/.worktrees/lock1" 2>&1); rc=$?
check "install-deps, a failed install: the next install does not wait" \
  '[ $rc -eq 0 ] && [[ $out != *waiting* ]]'
# A process that pnpm leaves running does not hold the lock fd.
rm -f "$tmp/stray.fds" "$tmp/stray.fifo"
mkfifo "$tmp/stray.fifo"
out=$(cd "$repo/.worktrees/lock1" && PATH="$tmp/straybin:$PATH" "$repo/scripts/install-deps" 2>&1); rc=$?
stray=$(cat "$tmp/stray.pid" 2>/dev/null)
check "install-deps, a process that pnpm leaves running: exit 0, the process does not have the lock fd" \
  '[ $rc -eq 0 ] && grep -q -- " -> " "$tmp/stray.fds" && ! grep -q worktree-install.lock "$tmp/stray.fds"'
out=$(deps "$repo/.worktrees/lock1" 2>&1); rc=$?
check "install-deps, a process that pnpm leaves running: the next install does not wait" \
  '[ $rc -eq 0 ] && [[ $out != *waiting* ]]'
[ -n "$stray" ] && kill "$stray" 2>/dev/null

# A SIGTERM during the install, as the runner sends it at a stop of the run: to make and to each
# of its child processes. The undo of scripts/worktree removes the worktree and the branch.
rm -f "$tmp/install-gate"
: >"$tmp/install-log"
PATH="$tmp/pnpmbin:$PATH" WORKTREE_SKIP_INSTALL= setsid bash -c 'cd "$1" && exec make --no-print-directory worktree NAME=term' _ "$repo" \
  >"$tmp/term.out" 2>&1 & pterm=$!
if wait_for "$tmp/install-log" "start term"; then
  started=$([ -d "$repo/.worktrees/term" ] && git -C "$repo" show-ref --verify --quiet refs/heads/term && echo yes)
  kill -TERM -- -"$pterm"
  wait "$pterm"; rc=$?
  check "a SIGTERM during the install: make exits, not 0" '[ "$started" = yes ] && [ $rc -ne 0 ]'
  check "a SIGTERM during the install: the undo removes the worktree and the branch" \
    '[ ! -e "$repo/.worktrees/term" ] && ! git -C "$repo" show-ref --verify --quiet refs/heads/term && grep -qF "removing .worktrees/term" "$tmp/term.out"'
  check "a SIGTERM during the install: the worktree is not in git worktree list" \
    '! git -C "$repo" worktree list | grep -qF "/.worktrees/term"'
  touch "$tmp/install-gate"
else
  no_signal "a SIGTERM during the install" "$tmp/install-log" "start term" "$pterm" "$tmp/install-gate" term
fi

# A SIGHUP during the install: the trap of HUP runs the same undo.
rm -f "$tmp/install-gate"
: >"$tmp/install-log"
PATH="$tmp/pnpmbin:$PATH" WORKTREE_SKIP_INSTALL= setsid bash -c 'cd "$1" && exec make --no-print-directory worktree NAME=hup' _ "$repo" \
  >"$tmp/hup.out" 2>&1 & phup=$!
if wait_for "$tmp/install-log" "start hup"; then
  started=$([ -d "$repo/.worktrees/hup" ] && git -C "$repo" show-ref --verify --quiet refs/heads/hup && echo yes)
  kill -HUP -- -"$phup"
  wait "$phup"; rc=$?
  # One check for each condition. When a check fails, the case prints the output of make.
  fails_before=$fails
  check "a SIGHUP during the install: the worktree and the branch are there at the signal" '[ "$started" = yes ]'
  check "a SIGHUP during the install: make exits, not 0" '[ $rc -ne 0 ]'
  check "a SIGHUP during the install: the undo removes the worktree" '[ ! -e "$repo/.worktrees/hup" ]'
  check "a SIGHUP during the install: the undo deletes the branch" '! git -C "$repo" show-ref --verify --quiet refs/heads/hup'
  check "a SIGHUP during the install: the output says that the undo removes the worktree" \
    'grep -qF "removing .worktrees/hup" "$tmp/hup.out"'
  check "a SIGHUP during the install: the worktree is not in git worktree list" \
    '! git -C "$repo" worktree list | grep -qF "/.worktrees/hup"'
  if [ $fails -ne $fails_before ]; then
    echo "     the output of make (exit $rc):"
    sed 's/^/     | /' "$tmp/hup.out"
  fi
  touch "$tmp/install-gate"
else
  no_signal "a SIGHUP during the install" "$tmp/install-log" "start hup" "$phup" "$tmp/install-gate" hup
fi

# A SIGTERM while git worktree add runs for a new branch: the script made the branch, and the
# worktree can be there. A git on PATH runs the real git worktree add, then waits for a gate file.
real_git=$(command -v git)
mkdir -p "$tmp/addgatebin"
cat >"$tmp/addgatebin/git" <<STUB
#!/bin/bash
"$real_git" "\$@"; rc=\$?
if [ "\$1 \$2" = "worktree add" ]; then
  echo added >>"$tmp/git-log"
  i=0; while [ ! -e "$tmp/git-gate" ] && [ \$i -lt 100 ]; do sleep 0.1; i=\$((i + 1)); done
fi
exit \$rc
STUB
chmod +x "$tmp/addgatebin/git"
rm -f "$tmp/git-gate" "$tmp/git-log"
PATH="$tmp/addgatebin:$PATH" setsid bash -c 'cd "$1" && exec make --no-print-directory worktree NAME=termadd' _ "$repo" \
  >"$tmp/termadd.out" 2>&1 & padd=$!
if wait_for "$tmp/git-log" added; then
  started=$(git -C "$repo" show-ref --verify --quiet refs/heads/termadd && echo yes)
  kill -TERM -- -"$padd"
  wait "$padd"; rc=$?
  check "a SIGTERM during git worktree add of a new branch: the undo removes the worktree and the branch" \
    '[ "$started" = yes ] && [ $rc -ne 0 ] && [ ! -e "$repo/.worktrees/termadd" ] && ! git -C "$repo" show-ref --verify --quiet refs/heads/termadd'
  touch "$tmp/git-gate"
else
  no_signal "a SIGTERM during git worktree add of a new branch" "$tmp/git-log" added "$padd" "$tmp/git-gate" termadd
fi

# A signal other than HUP, INT or TERM stops git worktree add, e.g. SIGUSR1: git exits with
# 128 + the signal, and the undo removes the worktree and the branch. A git on PATH runs the real
# git worktree add, then stops itself with SIGUSR1. Bash ignores SIGQUIT in itself.
mkdir -p "$tmp/usr1bin"
cat >"$tmp/usr1bin/git" <<STUB
#!/bin/bash
"$real_git" "\$@"; rc=\$?
if [ "\$1 \$2" = "worktree add" ]; then
  kill -USR1 \$\$
fi
exit \$rc
STUB
chmod +x "$tmp/usr1bin/git"
out=$(PATH="$tmp/usr1bin:$PATH" mw NAME=usr1add 2>&1); rc=$?
check "a SIGUSR1 stops git worktree add: the undo removes the worktree and the branch" \
  '[ $rc -ne 0 ] && [[ $out == *"removing .worktrees/usr1add"* ]] && [ ! -e "$repo/.worktrees/usr1add" ] && ! git -C "$repo" show-ref --verify --quiet refs/heads/usr1add'

# Two runs with the same NAME or BRANCH: the other run adds its worktree between the checks of
# this run and its git worktree add. git worktree add fails, and the undo removes nothing of the
# other run. A git on PATH makes the other worktree with the real git at the first git branch
# --track or --no-track, or git worktree add, of the script, then runs the real command.
mkdir -p "$tmp/racebin"
cat >"$tmp/racebin/git" <<STUB
#!/bin/bash
if [[ "\$1 \$2" == "worktree add" || "\$1 \$2" == "branch --track" || "\$1 \$2" == "branch --no-track" ]] && [ ! -e "$tmp/race-done" ]; then
  : >"$tmp/race-done"
  "$real_git" worktree add --quiet -b "\$RACE_BRANCH" "\$RACE_PATH" >/dev/null 2>&1
  echo other >"\$RACE_PATH/other.txt"
fi
exec "$real_git" "\$@"
STUB
chmod +x "$tmp/racebin/git"
rm -f "$tmp/race-done"
out=$(PATH="$tmp/racebin:$PATH" RACE_BRANCH=race-other RACE_PATH=.worktrees/race-a mw NAME=race-a 2>&1); rc=$?
check "another run adds the same path first: exit 1, its worktree, its file and its branch stay" \
  '[ $rc -ne 0 ] && [ "$(cat "$repo/.worktrees/race-a/other.txt" 2>/dev/null)" = other ] && [ "$(git -C "$repo/.worktrees/race-a" branch --show-current 2>/dev/null)" = race-other ] && git -C "$repo" show-ref --verify --quiet refs/heads/race-other && ! git -C "$repo" show-ref --verify --quiet refs/heads/race-a'
rm -f "$tmp/race-done"
out=$(PATH="$tmp/racebin:$PATH" RACE_BRANCH=race-b RACE_PATH=.worktrees/race-b-other mw NAME=race-b 2>&1); rc=$?
check "another run checks out the same BRANCH first: exit 1, its worktree, its file and the branch stay" \
  '[ $rc -ne 0 ] && [ ! -e "$repo/.worktrees/race-b" ] && [ "$(cat "$repo/.worktrees/race-b-other/other.txt" 2>/dev/null)" = other ] && [ "$(git -C "$repo/.worktrees/race-b-other" branch --show-current 2>/dev/null)" = race-b ] && git -C "$repo" show-ref --verify --quiet refs/heads/race-b'
# The same race when the branch is on origin only: git branch --track makes the branch.
git -C "$repo" push -q origin origin/main:refs/heads/race-t 2>/dev/null
git -C "$repo" fetch -q origin
rm -f "$tmp/race-done"
out=$(PATH="$tmp/racebin:$PATH" RACE_BRANCH=race-t-other RACE_PATH=.worktrees/race-t mw NAME=race-t 2>&1); rc=$?
check "another run adds the same path first, the branch is on origin: exit 1, its worktree and its file stay, the branch of this run is deleted" \
  '[ $rc -ne 0 ] && [ "$(cat "$repo/.worktrees/race-t/other.txt" 2>/dev/null)" = other ] && [ "$(git -C "$repo/.worktrees/race-t" branch --show-current 2>/dev/null)" = race-t-other ] && ! git -C "$repo" show-ref --verify --quiet refs/heads/race-t && git -C "$repo" show-ref --verify --quiet refs/remotes/origin/race-t'

# Another run with the same BRANCH sees the branch that this run made, and adds its worktree on it
# before the git worktree add of this run. git worktree add fails, and the undo keeps the branch:
# the worktree of the other run uses it. A git on PATH runs the real git worktree add of the other
# run at the first git worktree add of the script, then runs the real command.
mkdir -p "$tmp/sharebin"
cat >"$tmp/sharebin/git" <<STUB
#!/bin/bash
if [ "\$1 \$2" = "worktree add" ] && [ ! -e "$tmp/share-done" ]; then
  : >"$tmp/share-done"
  "$real_git" worktree add --quiet "\$RACE_PATH" "\$RACE_BRANCH" >/dev/null 2>&1
fi
exec "$real_git" "\$@"
STUB
chmod +x "$tmp/sharebin/git"
rm -f "$tmp/share-done"
out=$(PATH="$tmp/sharebin:$PATH" RACE_BRANCH=shared RACE_PATH=.worktrees/share-other mw NAME=share-a BRANCH=shared 2>&1); rc=$?
check "another run checks out the branch of this run before its git worktree add: exit 1, the branch and the worktree of the other run stay" \
  '[ $rc -ne 0 ] && [ ! -e "$repo/.worktrees/share-a" ] && git -C "$repo" show-ref --verify --quiet refs/heads/shared && [ "$(git -C "$repo/.worktrees/share-other" rev-parse HEAD 2>/dev/null)" = "$(git -C "$repo" rev-parse origin/main)" ] && [[ $out == *"WARN: the branch shared is not deleted"* ]] && [[ $out != *"deleted the branch shared"* ]]'

# The same race with the same NAME, and BRANCH=NAME: the other run adds .worktrees/<NAME> on the
# branch that this run made. git worktree add of this run fails, and $WT is the worktree of the
# other run, so the undo keeps the branch.
rm -f "$tmp/share-done"
out=$(PATH="$tmp/sharebin:$PATH" RACE_BRANCH=samename RACE_PATH=.worktrees/samename mw NAME=samename 2>&1); rc=$?
check "another run with the same NAME adds its worktree on the branch of this run: exit 1, the branch and the worktree of the other run stay" \
  '[ $rc -ne 0 ] && git -C "$repo" show-ref --verify --quiet refs/heads/samename && [ "$(git -C "$repo/.worktrees/samename" symbolic-ref HEAD 2>/dev/null)" = refs/heads/samename ] && [[ $out == *"WARN: the branch samename is not deleted"* ]] && [[ $out != *"deleted the branch samename"* ]]'

# A SIGTERM that stops git branch before it makes the branch: the undo deletes no branch and does
# not say that it did. A git on PATH sends SIGTERM to the script at git branch --no-track, and
# exits with 143 with no branch.
mkdir -p "$tmp/nobrbin"
cat >"$tmp/nobrbin/git" <<STUB
#!/bin/bash
if [ "\$1 \$2" = "branch --no-track" ]; then
  kill -TERM \$PPID
  exit 143
fi
exec "$real_git" "\$@"
STUB
chmod +x "$tmp/nobrbin/git"
out=$(PATH="$tmp/nobrbin:$PATH" mw NAME=nobr 2>&1); rc=$?
check "a SIGTERM that stops git branch before it makes the branch: exit not 0, no branch, no line that says that the branch is deleted" \
  '[ $rc -ne 0 ] && ! git -C "$repo" show-ref --verify --quiet refs/heads/nobr && [[ $out != *"deleted the branch"* ]] && [[ $out != *"WARN: the branch nobr"* ]]'

# A fetch moves origin/<branch> between the read of the start point and git branch --track. Then
# git worktree add fails. The branch of this run is on the new tip of origin, and the undo deletes
# it with no WARN. A git on PATH moves origin/<branch> to a new commit at git branch --track, and
# fails at git worktree add.
git -C "$repo" push -q origin origin/main:refs/heads/movedorigin 2>/dev/null
git -C "$repo" fetch -q origin
moved=$(git -C "$repo" commit-tree -p origin/main -m moved "$(git -C "$repo" rev-parse 'origin/main^{tree}')")
mkdir -p "$tmp/movebin"
cat >"$tmp/movebin/git" <<STUB
#!/bin/bash
if [ "\$1 \$2" = "branch --track" ]; then
  "$real_git" update-ref refs/remotes/origin/movedorigin $moved
fi
if [ "\$1 \$2" = "worktree add" ]; then
  exit 1
fi
exec "$real_git" "\$@"
STUB
chmod +x "$tmp/movebin/git"
out=$(PATH="$tmp/movebin:$PATH" mw NAME=movedorigin 2>&1); rc=$?
check "origin/<branch> moves before git branch --track, then git worktree add fails: exit 1, the branch of this run is deleted, no WARN" \
  '[ $rc -ne 0 ] && ! git -C "$repo" show-ref --verify --quiet refs/heads/movedorigin && [[ $out != *"WARN: the branch movedorigin"* ]]'

# A SIGTERM to the script only, while its git branch fails because another run made the branch
# first: the branch is of the other run, and the undo keeps it. A git on PATH makes the branch with
# the real git at the git branch --no-track of the script, runs the real command, sends SIGTERM to
# the script, then exits with the status of git. Bash runs the trap after git exits.
mkdir -p "$tmp/brtermbin"
cat >"$tmp/brtermbin/git" <<STUB
#!/bin/bash
if [ "\$1 \$2" = "branch --no-track" ]; then
  "$real_git" branch --no-track "\$3" "\$4" >/dev/null 2>&1
  "$real_git" "\$@"; rc=\$?
  kill -TERM \$PPID
  exit \$rc
fi
exec "$real_git" "\$@"
STUB
chmod +x "$tmp/brtermbin/git"
out=$(PATH="$tmp/brtermbin:$PATH" mw NAME=brterm 2>&1); rc=$?
check "a SIGTERM to the script while git branch fails because another run made the branch: exit not 0, the branch of the other run stays" \
  '[ $rc -ne 0 ] && [ ! -e "$repo/.worktrees/brterm" ] && git -C "$repo" show-ref --verify --quiet refs/heads/brterm'

# A SIGTERM to the script only, right after git branch --track succeeds, when a fetch moved
# origin/<branch> after the read of the start point: the trap runs before make_branch reads the
# tip, so on_signal reads it. The undo deletes the branch of this run with no WARN. A git on PATH
# moves origin/<branch> at git branch --track, runs the real command, sends SIGTERM to the
# script, then exits 0.
git -C "$repo" push -q origin origin/main:refs/heads/sigmoved 2>/dev/null
git -C "$repo" fetch -q origin
sigmoved=$(git -C "$repo" commit-tree -p origin/main -m sigmoved "$(git -C "$repo" rev-parse 'origin/main^{tree}')")
mkdir -p "$tmp/sigmovebin"
cat >"$tmp/sigmovebin/git" <<STUB
#!/bin/bash
if [ "\$1 \$2" = "branch --track" ]; then
  "$real_git" update-ref refs/remotes/origin/sigmoved $sigmoved
  "$real_git" "\$@" >/dev/null 2>&1 || exit \$?
  kill -TERM \$PPID
  exit 0
fi
exec "$real_git" "\$@"
STUB
chmod +x "$tmp/sigmovebin/git"
out=$(PATH="$tmp/sigmovebin:$PATH" mw NAME=sigmoved 2>&1); rc=$?
check "a SIGTERM to the script right after git branch --track, origin/<branch> moved: exit not 0, the branch of this run is deleted, no WARN" \
  '[ $rc -ne 0 ] && [ ! -e "$repo/.worktrees/sigmoved" ] && ! git -C "$repo" show-ref --verify --quiet refs/heads/sigmoved && [[ $out != *"WARN: the branch sigmoved"* ]]'

# A SIGTERM to the script only, while its git worktree add fails because another run with the same
# NAME added the worktree first: the worktree is of the other run, and the undo does not remove
# it. A git on PATH adds the other worktree with the real git at git worktree add, runs the real
# command, sends SIGTERM to the script, then exits with the status of git.
mkdir -p "$tmp/addtermbin"
cat >"$tmp/addtermbin/git" <<STUB
#!/bin/bash
if [ "\$1 \$2" = "worktree add" ]; then
  "$real_git" worktree add --quiet -b addterm-other "\$3" >/dev/null 2>&1
  echo other >"\$3/other.txt"
  "$real_git" "\$@"; rc=\$?
  kill -TERM \$PPID
  exit \$rc
fi
exec "$real_git" "\$@"
STUB
chmod +x "$tmp/addtermbin/git"
out=$(PATH="$tmp/addtermbin:$PATH" mw NAME=addterm 2>&1); rc=$?
check "a SIGTERM to the script while git worktree add fails because another run added the worktree: exit not 0, the worktree of the other run and its file stay" \
  '[ $rc -ne 0 ] && [ "$(cat "$repo/.worktrees/addterm/other.txt" 2>/dev/null)" = other ] && [ "$(git -C "$repo/.worktrees/addterm" branch --show-current 2>/dev/null)" = addterm-other ] && [[ $out != *"removing .worktrees/addterm"* ]]'

# A second SIGTERM during the undo, as GNU make sends it to its child after the SIGTERM of the
# runner: the undo continues to the end. A git on PATH logs the pid of the script at git
# worktree remove, then waits for a gate file, then runs the real git.
mkdir -p "$tmp/rmgitbin"
cat >"$tmp/rmgitbin/git" <<STUB
#!/bin/bash
if [ "\$1 \$2" = "worktree remove" ]; then
  echo "remove \$PPID" >>"$tmp/rm-log"
  i=0; while [ ! -e "$tmp/rm-gate" ] && [ \$i -lt 100 ]; do sleep 0.1; i=\$((i + 1)); done
fi
exec "$real_git" "\$@"
STUB
chmod +x "$tmp/rmgitbin/git"
rm -f "$tmp/install-gate" "$tmp/rm-gate" "$tmp/rm-log"
: >"$tmp/install-log"
PATH="$tmp/rmgitbin:$tmp/pnpmbin:$PATH" WORKTREE_SKIP_INSTALL= setsid bash -c 'cd "$1" && exec make --no-print-directory worktree NAME=term2' _ "$repo" \
  >"$tmp/term2.out" 2>&1 & pterm2=$!
wait_for "$tmp/install-log" "start term2"
started=$([ -d "$repo/.worktrees/term2" ] && git -C "$repo" show-ref --verify --quiet refs/heads/term2 && echo yes)
kill -TERM -- -"$pterm2"
wait_for "$tmp/rm-log" "remove "
script_pid=$(sed -n 's/^remove //p' "$tmp/rm-log" | head -1)
[ -n "$script_pid" ] && kill -TERM "$script_pid" 2>/dev/null
touch "$tmp/rm-gate"
wait "$pterm2"
# make can exit before the script: wait for the script, 10 s at most.
i=0; while [ -n "$script_pid" ] && kill -0 "$script_pid" 2>/dev/null && [ $i -lt 100 ]; do sleep 0.1; i=$((i + 1)); done
check "a second SIGTERM during the undo: the undo removes the worktree and the branch" \
  '[ "$started" = yes ] && [ -n "$script_pid" ] && [ ! -e "$repo/.worktrees/term2" ] && ! git -C "$repo" show-ref --verify --quiet refs/heads/term2'
touch "$tmp/install-gate"

# The bin check. A fake pnpm install writes a bin in node_modules/.bin at the root and in
# packages/web, with the mode of PNPM_STUB_BIN_MODE (default 755).
mkdir -p "$tmp/binbin"
cat >"$tmp/binbin/pnpm" <<STUB
#!/bin/sh
case "\$1" in
  store) echo "$tmp/pnpm-store/v11" ;;
  install)
    for d in node_modules/.bin packages/web/node_modules/.bin; do
      mkdir -p "\$d" && printf '#!/bin/sh\n' >"\$d/vitest" && chmod "\${PNPM_STUB_BIN_MODE:-755}" "\$d/vitest"
    done
    printf '#!/bin/sh\n' >node_modules/.bin/tsc && chmod 755 node_modules/.bin/tsc ;;
esac
STUB
chmod +x "$tmp/binbin/pnpm"
bm() { PATH="$tmp/binbin:$PATH" WORKTREE_SKIP_INSTALL= mw "$@"; }
out=$(bm NAME=bins-ok 2>&1); rc=$?
check "a new worktree, all bins executable: exit 0, the output ends with WORKTREE=<path>" \
  '[ $rc -eq 0 ] && [ -x "$repo/.worktrees/bins-ok/node_modules/.bin/vitest" ] && [ "$(printf "%s\n" "$out" | tail -1)" = "WORKTREE=$repo/.worktrees/bins-ok" ]'
out=$(PNPM_STUB_BIN_MODE=644 bm NAME=bins-bad 2>&1); rc=$?
check "a new worktree, bins not executable: exit 1, each bad bin and the fix, no WORKTREE=" \
  '[ $rc -ne 0 ] && [[ $out == *"not executable"* ]] && [[ $out == *".worktrees/bins-bad/node_modules/.bin/vitest"* ]] && [[ $out == *"$repo/.worktrees/bins-bad/packages/web/node_modules/.bin/vitest"* ]] && [[ $out != *"node_modules/.bin/tsc"* ]] && [[ $out == *"pnpm install --frozen-lockfile again"* ]] && [[ $out != *WORKTREE=* ]]'
check "a new worktree, bins not executable: the undo removes the worktree and the branch" \
  '[ ! -e "$repo/.worktrees/bins-bad" ] && ! git -C "$repo" show-ref --verify --quiet refs/heads/bins-bad'
out=$(bm NAME=bins-ok 2>&1); rc=$?
check "an existing worktree, all bins executable: exit 0, no change" \
  '[ $rc -eq 0 ] && [[ $out == *"bins-ok exists: no change."* ]] && [ "$(printf "%s\n" "$out" | tail -1)" = "WORKTREE=$repo/.worktrees/bins-ok" ]'
mkdir "$repo/.worktrees/bins-ok/node_modules/.bin/a-dir"
out=$(bm NAME=bins-ok 2>&1); rc=$?
check "an existing worktree, a directory in .bin: exit 1, the directory, no WORKTREE=" \
  '[ $rc -ne 0 ] && [[ $out == *"$repo/.worktrees/bins-ok/node_modules/.bin/a-dir"* ]] && [[ $out != *WORKTREE=* ]]'
rmdir "$repo/.worktrees/bins-ok/node_modules/.bin/a-dir"
chmod 644 "$repo/.worktrees/bins-ok/packages/web/node_modules/.bin/vitest"
out=$(bm NAME=bins-ok 2>&1); rc=$?
check "an existing worktree, a bin not executable: exit 1, the bad bin and the fix, no WORKTREE=" \
  '[ $rc -ne 0 ] && [[ $out == *"$repo/.worktrees/bins-ok/packages/web/node_modules/.bin/vitest"* ]] && [[ $out != *".worktrees/bins-ok/node_modules/.bin/vitest"* ]] && [[ $out == *"pnpm install --frozen-lockfile in $repo/.worktrees/bins-ok again"* ]] && [[ $out != *WORKTREE=* ]]'
check "an existing worktree, a bin not executable: the worktree, the branch and the mode stay" \
  '[ -d "$repo/.worktrees/bins-ok" ] && git -C "$repo" show-ref --verify --quiet refs/heads/bins-ok && [ ! -x "$repo/.worktrees/bins-ok/packages/web/node_modules/.bin/vitest" ]'
out=$(bm NAME=bins-other BRANCH=bins-ok 2>&1); rc=$?
check "the branch in a worktree with a bin not executable: exit 1, no WORKTREE=" \
  '[ $rc -ne 0 ] && [[ $out == *"packages/web/node_modules/.bin/vitest"* ]] && [[ $out != *WORKTREE=* ]] && [ ! -e "$repo/.worktrees/bins-other" ]'
# WORKTREE_SKIP_INSTALL=1: a post-checkout hook writes a bin that is not executable. No check.
mkdir -p "$tmp/binhooks"
printf '#!/bin/sh\nmkdir -p node_modules/.bin && : >node_modules/.bin/vitest && chmod 644 node_modules/.bin/vitest\n' >"$tmp/binhooks/post-checkout"
chmod +x "$tmp/binhooks/post-checkout"
out=$(GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0="$tmp/binhooks" mw NAME=bins-skip 2>&1); rc=$?
check "WORKTREE_SKIP_INSTALL=1: no check on a new worktree" \
  '[ $rc -eq 0 ] && [ -f "$repo/.worktrees/bins-skip/node_modules/.bin/vitest" ] && [ ! -x "$repo/.worktrees/bins-skip/node_modules/.bin/vitest" ] && [ "$(printf "%s\n" "$out" | tail -1)" = "WORKTREE=$repo/.worktrees/bins-skip" ]'

# The making marker: <git common dir>/watchtower-worktree-making/<key>, where the key is NAME with
# each '/' as ':'. A run writes it before git worktree add and removes it as its last step. A
# worktree with the marker is half-made.
making="$repo/.git/watchtower-worktree-making"
# A new worktree: a post-checkout hook records the marker during git worktree add.
mkdir -p "$tmp/markhooks"
printf '#!/bin/sh\n[ -f "%s/fresh" ] && echo marked >"%s/fresh-hook"\nexit 0\n' "$making" "$tmp" >"$tmp/markhooks/post-checkout"
chmod +x "$tmp/markhooks/post-checkout"
out=$(GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0="$tmp/markhooks" mw NAME=fresh 2>&1); rc=$?
check "a new worktree: the marker exists during git worktree add, and is gone at the end" \
  '[ $rc -eq 0 ] && [ "$(cat "$tmp/fresh-hook" 2>/dev/null)" = marked ] && [ ! -e "$making/fresh" ] && [[ $out != *WARN* ]] && [ "$(printf "%s\n" "$out" | tail -1)" = "WORKTREE=$repo/.worktrees/fresh" ]'
# A run that fails removes the marker.
out=$(mw NAME=nobase BASE=no-such-ref 2>&1); rc=$?
check "a run that fails before git worktree add: no worktree, no marker" '[ $rc -ne 0 ] && [ ! -e "$repo/.worktrees/nobase" ] && [ ! -e "$making/nobase" ]'
out=$(PATH="$tmp/failbin:$PATH" WORKTREE_SKIP_INSTALL= mw NAME=failmark 2>&1); rc=$?
check "a failed install: no worktree, no branch, no marker" \
  '[ $rc -ne 0 ] && [ ! -e "$repo/.worktrees/failmark" ] && ! git -C "$repo" show-ref --verify --quiet refs/heads/failmark && [ ! -e "$making/failmark" ]'

# The cuts. A fake pnpm: store prints the store, install logs its dir and, with CUT_HANG=1,
# waits 30 s. cut_start <out> <env>...: make worktree in a session of its own, in the
# background, as the runner session; cut_pid is the id of the session.
mkdir -p "$tmp/cutbin"
cat >"$tmp/cutbin/pnpm" <<STUB
#!/bin/sh
case "\$1" in
  store) echo "$tmp/pnpm-store/v11" ;;
  install)
    echo "install \$PWD" >>"$tmp/cut-log"
    [ -z "\${CUT_HANG:-}" ] || exec sleep 30 ;;
esac
STUB
chmod +x "$tmp/cutbin/pnpm"
cut_start() {
  local log=$1; shift
  (cd "$repo" && exec env PATH="$tmp/gitbin:$tmp/cutbin:$PATH" WORKTREE_SKIP_INSTALL= "$@" setsid make --no-print-directory worktree) >"$log" 2>&1 &
  cut_pid=$!
}
cut_wt="$repo/.worktrees/cut"
: >"$tmp/cut-log"
cut_start "$tmp/cut.out" CUT_HANG=1 NAME=cut
wait_for "$tmp/cut-log" "install $cut_wt"
kill -KILL -- -"$cut_pid"; wait "$cut_pid" 2>/dev/null
check "a SIGKILL during the install: the worktree stays half-made, with its marker and its branch" \
  '[ -d "$cut_wt" ] && [ -f "$making/cut" ] && git -C "$repo" show-ref --verify --quiet refs/heads/cut'
: >"$tmp/cut-log"
out=$(PATH="$tmp/cutbin:$PATH" WORKTREE_SKIP_INSTALL= mw NAME=cut 2>&1); rc=$?
check "a SIGKILL during the install: the next make worktree installs again and prints WORKTREE= for the same path" \
  '[ $rc -eq 0 ] && grep -qxF "install $cut_wt" "$tmp/cut-log" && [ "$(printf "%s\n" "$out" | tail -1)" = "WORKTREE=$cut_wt" ] && [[ $out != *"no change"* ]]'
check "the remake: one WARN line names the half-made worktree, the branch stays, the marker is gone" \
  '[ "$(printf "%s\n" "$out" | grep -cxF "WARN: worktree: .worktrees/cut is half-made (a make was cut); removing it and making it again.")" -eq 1 ] && [[ $out == *"==> .worktrees/cut on the local branch cut"* ]] && [ ! -e "$making/cut" ] && [ "$(git -C "$cut_wt" branch --show-current)" = cut ]'

# A SIGTERM during the install: the undo removes the worktree, the branch and the marker.
cut_start "$tmp/term.out" CUT_HANG=1 NAME=term
wait_for "$tmp/cut-log" "install $repo/.worktrees/term"
kill -TERM -- -"$cut_pid"; wait "$cut_pid" 2>/dev/null
check "a SIGTERM during the install: no worktree, no branch, no marker" \
  '[ ! -e "$repo/.worktrees/term" ] && ! git -C "$repo" show-ref --verify --quiet refs/heads/term && [ ! -e "$making/term" ]'

# A SIGKILL after the marker and before git worktree add: the fetch hangs.
rm -f "$tmp/fetchcut-log"
cut_start "$tmp/fetchcut.out" GIT_STUB_FETCH_LOG="$tmp/fetchcut-log" GIT_STUB_HANG_FETCH=1 NAME=fetchcut
wait_for "$tmp/fetchcut-log" fetch
kill -KILL -- -"$cut_pid"; wait "$cut_pid" 2>/dev/null
check "a SIGKILL before git worktree add: the marker, and no worktree" '[ -f "$making/fetchcut" ] && [ ! -e "$repo/.worktrees/fetchcut" ]'
out=$(mw NAME=fetchcut 2>&1); rc=$?
check "a SIGKILL before git worktree add: the next make worktree makes it as new, with no WARN, and no marker stays" \
  '[ $rc -eq 0 ] && [[ $out == *"==> .worktrees/fetchcut on the new branch fetchcut"* ]] && [[ $out != *WARN* ]] && [ ! -e "$making/fetchcut" ] && [ "$(printf "%s\n" "$out" | tail -1)" = "WORKTREE=$repo/.worktrees/fetchcut" ]'

# A marker with no worktree, and a NAME with slashes: the run makes the worktree as new. The key
# of the marker is flat: each '/' of NAME is ':'.
: >"$making/ghost:deep:x"
out=$(mw NAME=ghost/deep/x 2>&1); rc=$?
check "a marker with no worktree: a new worktree, no WARN, the marker is gone" \
  '[ $rc -eq 0 ] && [[ $out == *"on the new branch ghost/deep/x"* ]] && [[ $out != *WARN* ]] && [ ! -e "$making/ghost:deep:x" ] && [ -d "$repo/.worktrees/ghost/deep/x" ]'

# Nested NAMEs: the marker of one NAME is never the marker or the directory of another. git
# refuses a branch q beside a branch q/x, so NAME=q gets another BRANCH.
mw NAME=pre/x >/dev/null 2>&1
echo work >"$repo/.worktrees/pre/x/work.txt"
# .worktrees/pre is only the parent of the worktree pre/x, with no marker: NAME=pre fails with the
# path and the worktrees in it, and changes nothing.
out=$(mw NAME=pre 2>&1); rc=$?
check "a dir that is only the parent of a worktree, no marker: exit not 0, a message that names it and its worktrees, no WORKTREE=" \
  '[ $rc -ne 0 ] && [[ $out == *"scripts/worktree: .worktrees/pre is not a worktree: git commands in it use the main checkout. It is only the parent of other worktrees: $repo/.worktrees/pre/x."* ]] && [[ $out != *WARN* ]] && [[ $out != *WORKTREE=* ]]'
check "a dir that is only the parent of a worktree, no marker: the dir, the work and the worktree in it stay" \
  '[ "$(cat "$repo/.worktrees/pre/x/work.txt" 2>/dev/null)" = work ] && git -C "$repo" worktree list --porcelain | grep -qxF "worktree $repo/.worktrees/pre/x" && [ ! -e "$repo/.worktrees/pre/.env" ] && [ ! -e "$making/pre" ]'
# A plain dir with no marker: NAME=plain fails with the path, and the dir stays.
mkdir -p "$repo/.worktrees/plain"
echo work >"$repo/.worktrees/plain/work.txt"
out=$(mw NAME=plain 2>&1); rc=$?
check "a plain dir, no marker: exit not 0, a message with the path, no WORKTREE=, the dir stays" \
  '[ $rc -ne 0 ] && [[ $out == *"scripts/worktree: .worktrees/plain is not a worktree: git commands in it use the main checkout. Remove .worktrees/plain by hand, or use another NAME."* ]] && [[ $out != *WORKTREE=* ]] && [ "$(cat "$repo/.worktrees/plain/work.txt" 2>/dev/null)" = work ] && [ ! -e "$repo/.worktrees/plain/.env" ] && [ ! -e "$making/plain" ]'
# A worktree whose .git is gone, and a prune removed its entry, with no marker: the same failure.
mw NAME=gone >/dev/null 2>&1
echo work >"$repo/.worktrees/gone/work.txt"
rm "$repo/.worktrees/gone/.git" && git -C "$repo" worktree prune
out=$(mw NAME=gone 2>&1); rc=$?
check "a worktree whose .git is gone, no marker: exit not 0, a message with the path, no WORKTREE=, the dir stays" \
  '[ $rc -ne 0 ] && [[ $out == *"scripts/worktree: .worktrees/gone is not a worktree: git commands in it use the main checkout. Remove .worktrees/gone by hand, or use another NAME."* ]] && [[ $out != *WORKTREE=* ]] && [ "$(cat "$repo/.worktrees/gone/work.txt" 2>/dev/null)" = work ] && [ ! -e "$making/gone" ]'
# A worktree whose .git is gone, and git still lists it (no prune), with no marker: the same
# failure.
mw NAME=gone2 >/dev/null 2>&1
echo work >"$repo/.worktrees/gone2/work.txt"
rm "$repo/.worktrees/gone2/.git"
out=$(mw NAME=gone2 2>&1); rc=$?
check "a worktree whose .git is gone, no prune, no marker: exit not 0, a message with the path, no WORKTREE=, the dir stays" \
  '[ $rc -ne 0 ] && [[ $out == *"scripts/worktree: .worktrees/gone2 is not a worktree: git commands in it use the main checkout. Remove .worktrees/gone2 by hand, or use another NAME."* ]] && [[ $out != *WORKTREE=* ]] && [ "$(cat "$repo/.worktrees/gone2/work.txt" 2>/dev/null)" = work ] && [ ! -e "$making/gone2" ]'
mw NAME=q/x >/dev/null 2>&1
git -C "$repo" worktree remove --force "$repo/.worktrees/q/x" && rmdir "$repo/.worktrees/q"
out=$(mw NAME=q BRANCH=q-top 2>&1); rc=$?
check "nested NAMEs: NAME=q after NAME=q/x was made and removed makes .worktrees/q" \
  '[ $rc -eq 0 ] && [[ $out == *"on the new branch q-top from"* ]] && [ "$(printf "%s\n" "$out" | tail -1)" = "WORKTREE=$repo/.worktrees/q" ] && [ ! -e "$making/q" ]'
: >"$making/r"
out=$(mw NAME=r/x 2>&1); rc=$?
check "nested NAMEs: a stale marker of NAME=r does not stop NAME=r/x" \
  '[ $rc -eq 0 ] && [ "$(printf "%s\n" "$out" | tail -1)" = "WORKTREE=$repo/.worktrees/r/x" ] && [ ! -e "$making/r:x" ]'
rm -f "$making/r"
# A stale marker of NAME=s, and .worktrees/s is only the parent of the worktree s/x: NAME=s fails,
# and does not remove .worktrees/s and the work in s/x. The marker goes.
: >"$making/s"
mw NAME=s/x >/dev/null 2>&1
echo work >"$repo/.worktrees/s/x/work.txt"
out=$(mw NAME=s BRANCH=s-top 2>&1); rc=$?
check "a stale marker of a NAME whose dir is only the parent of a worktree: exit not 0, a message with the path, no WARN, the work and the worktree stay, the marker goes" \
  '[ $rc -ne 0 ] && [[ $out != *WARN* ]] && [[ $out != *WORKTREE=* ]] && [[ $out == *"scripts/worktree: .worktrees/s is not a worktree: git commands in it use the main checkout. It is only the parent of other worktrees: $repo/.worktrees/s/x."* ]] && [ "$(cat "$repo/.worktrees/s/x/work.txt" 2>/dev/null)" = work ] && git -C "$repo" worktree list --porcelain | grep -qxF "worktree $repo/.worktrees/s/x" && [ ! -e "$making/s" ]'
# .worktrees/t is a half-made worktree, and the worktree t/x is in it (git allows it): NAME=t
# fails, and does not remove .worktrees/t and the work in t/x.
mw NAME=t BRANCH=t-top >/dev/null 2>&1
: >"$making/t"
mw NAME=t/x >/dev/null 2>&1
echo work >"$repo/.worktrees/t/x/work.txt"
out=$(mw NAME=t BRANCH=t-top 2>&1); rc=$?
check "a half-made worktree with another worktree in it: exit not 0, a message that names it, the work, the worktree and the marker stay" \
  '[ $rc -ne 0 ] && [[ $out == *"has other worktrees in it: $repo/.worktrees/t/x."* ]] && [[ $out != *WARN* ]] && [[ $out != *WORKTREE=* ]] && [ "$(cat "$repo/.worktrees/t/x/work.txt" 2>/dev/null)" = work ] && git -C "$repo" worktree list --porcelain | grep -qxF "worktree $repo/.worktrees/t/x" && [ -f "$making/t" ]'
# The same for the worktree of $BRANCH under another NAME.
out=$(mw NAME=t-taker BRANCH=t-top 2>&1); rc=$?
check "the branch in a half-made worktree with another worktree in it: exit not 0, a message that names it, both worktrees and the marker stay" \
  '[ $rc -ne 0 ] && [[ $out == *"has other worktrees in it: $repo/.worktrees/t/x."* ]] && [[ $out != *WARN* ]] && [ "$(cat "$repo/.worktrees/t/x/work.txt" 2>/dev/null)" = work ] && [ "$(git -C "$repo/.worktrees/t" branch --show-current 2>/dev/null)" = t-top ] && [ ! -e "$repo/.worktrees/t-taker" ] && [ -f "$making/t" ]'
rm -f "$making/t"
# .worktrees/sw is half-made, and git still lists sw/x in it, but its dir is gone: the sweep
# moved it out and was cut before git worktree prune. NAME=sw removes sw and makes it again.
mw NAME=sw BRANCH=sw-top >/dev/null 2>&1
mw NAME=sw/x >/dev/null 2>&1
mkdir -p "$tmp/sw-trash"
mv "$repo/.worktrees/sw/x" "$tmp/sw-trash/x"
: >"$making/sw"
out=$(mw NAME=sw BRANCH=sw-top 2>&1); rc=$?
check "a half-made worktree with only a pruneable entry in it: exit 0, one WARN, it is made again" \
  '[ $rc -eq 0 ] && [[ $out == *"WARN: worktree: .worktrees/sw is half-made (a make was cut); removing it and making it again."* ]] && [[ $out == *"==> .worktrees/sw on the local branch sw-top"* ]] && [ "$(git -C "$repo/.worktrees/sw" branch --show-current)" = sw-top ] && [ ! -e "$making/sw" ]'
# .worktrees/p has a marker and is not a worktree: a cut undo removed its .git, and a prune
# removed its entry. NAME=p fails, and does not remove it.
mw NAME=p >/dev/null 2>&1
: >"$making/p"
echo work >"$repo/.worktrees/p/work.txt"
rm "$repo/.worktrees/p/.git" && git -C "$repo" worktree prune
out=$(mw NAME=p 2>&1); rc=$?
check "a marker on a dir that is not a worktree and has no worktree in it: exit not 0, a message with the path, the dir and the marker stay" \
  '[ $rc -ne 0 ] && [[ $out == *"scripts/worktree: .worktrees/p has a making marker ($making/p), and it is not a worktree"* ]] && [[ $out != *WARN* ]] && [[ $out != *WORKTREE=* ]] && [ "$(cat "$repo/.worktrees/p/work.txt" 2>/dev/null)" = work ] && [ -f "$making/p" ]'
rm -rf "$repo/.worktrees/p"
out=$(mw NAME=p 2>&1); rc=$?
check "the dir that is not a worktree is removed by hand: the next run makes it, and no marker stays" \
  '[ $rc -eq 0 ] && [ "$(printf "%s\n" "$out" | tail -1)" = "WORKTREE=$repo/.worktrees/p" ] && [ ! -e "$making/p" ]'
# A NAME that echo reads as an option: the key of the marker is the NAME.
out=$(mw NAME=-e BRANCH=dash-e 2>&1); rc=$?
check "NAME=-e: exit 0, and no marker stays" \
  '[ $rc -eq 0 ] && [ "$(printf "%s\n" "$out" | tail -1)" = "WORKTREE=$repo/.worktrees/-e" ] && [ ! -e "$making/-e" ]'

# A worktree made before the marker existed (no marker) is ready: no change.
git -C "$repo" worktree add -q -b old-wt "$repo/.worktrees/old" main
echo mine >"$repo/.worktrees/old/note.txt"
out=$(mw NAME=old BRANCH=old-wt 2>&1); rc=$?
check "an old worktree with no marker: exit 0, no change, no WARN" \
  '[ $rc -eq 0 ] && [[ $out == *"exists: no change"* ]] && [[ $out != *WARN* ]] && [ "$(cat "$repo/.worktrees/old/note.txt")" = mine ] && [ ! -e "$repo/.worktrees/old/.env" ]'

# $BRANCH is checked out in a half-made worktree of another name: the script removes it and
# makes .worktrees/$NAME on the branch.
mw NAME=holder BRANCH=half-shared >/dev/null 2>&1
: >"$making/holder"
out=$(mw NAME=taker BRANCH=half-shared 2>&1); rc=$?
check "the branch in a half-made worktree of another name: one WARN, that worktree goes, .worktrees/<name> on the branch" \
  '[ $rc -eq 0 ] && [ "$(printf "%s\n" "$out" | grep -cxF "WARN: worktree: $repo/.worktrees/holder is half-made (a make was cut); removing it and making it again.")" -eq 1 ] && [ ! -e "$repo/.worktrees/holder" ] && [ ! -e "$making/holder" ] && [ "$(git -C "$repo/.worktrees/taker" branch --show-current)" = half-shared ] && [ "$(printf "%s\n" "$out" | tail -1)" = "WORKTREE=$repo/.worktrees/taker" ]'
# The make of the worktree of $BRANCH fails while this make waits for its lock: its undo removes
# that worktree and its marker. A flock stub does that undo before the flock of fd 8.
mw NAME=holder2 BRANCH=half-gone >/dev/null 2>&1
: >"$making/holder2"
mkdir -p "$tmp/flockbin"
cat >"$tmp/flockbin/flock" <<STUB
#!/bin/sh
if [ "\$1 \$2" = "-n 8" ]; then
  git -C "$repo" worktree remove --force "$repo/.worktrees/holder2" && rm -f "$making/holder2"
fi
exec "$(command -v flock)" "\$@"
STUB
chmod +x "$tmp/flockbin/flock"
out=$(PATH="$tmp/flockbin:$PATH" mw NAME=taker2 BRANCH=half-gone 2>&1); rc=$?
check "the make of the worktree of the branch fails during the wait for its lock: exit 0, .worktrees/<name> on the branch" \
  '[ $rc -eq 0 ] && [ ! -e "$repo/.worktrees/holder2" ] && [ "$(git -C "$repo/.worktrees/taker2" branch --show-current 2>/dev/null)" = half-gone ] && [ "$(printf "%s\n" "$out" | tail -1)" = "WORKTREE=$repo/.worktrees/taker2" ] && [ ! -e "$making/taker2" ]'

# The removal of a half-made worktree fails: git worktree remove and rm fail. The run fails and
# names the path, and the marker stays. The next run removes the worktree.
mw NAME=stuck >/dev/null 2>&1
: >"$making/stuck"
# An rm on PATH fails on a path in .worktrees/, and removes the other paths, e.g. the marker.
mkdir -p "$tmp/rmwtbin"
printf '#!/bin/sh\nfor a; do case "$a" in *.worktrees/*) exit 1 ;; esac; done\nexec %s "$@"\n' "$(command -v rm)" >"$tmp/rmwtbin/rm"
chmod +x "$tmp/rmwtbin/rm"
out=$(PATH="$tmp/gitbin:$tmp/rmwtbin:$PATH" GIT_STUB_FAIL=remove mw NAME=stuck 2>&1); rc=$?
check "the removal of a half-made worktree fails: exit 1, a message with the path, the worktree and the marker stay" \
  '[ $rc -ne 0 ] && [[ $out == *"scripts/worktree: the removal of the half-made worktree .worktrees/stuck failed."* ]] && [[ $out != *WORKTREE=* ]] && [ -d "$repo/.worktrees/stuck" ] && [ -f "$making/stuck" ]'
out=$(mw NAME=stuck 2>&1); rc=$?
check "the removal of a half-made worktree fails: the next run removes it and makes it again" \
  '[ $rc -eq 0 ] && [[ $out == *"WARN: worktree: .worktrees/stuck is half-made (a make was cut); removing it and making it again."* ]] && [[ $out != *"no change"* ]] && [ ! -e "$making/stuck" ]'

# The undo cannot remove the worktree: the worktree keeps its marker, so the next run removes it.
# git worktree remove fails, and an rm on PATH fails on a path in .worktrees/ (rmwtbin).
out=$(PATH="$tmp/gitbin:$tmp/rmwtbin:$tmp/failbin:$PATH" GIT_STUB_FAIL=remove WORKTREE_SKIP_INSTALL= mw NAME=keepmark 2>&1); rc=$?
check "a failed install and an undo that cannot remove the worktree: the worktree and its marker stay" \
  '[ $rc -ne 0 ] && [[ $out == *"WARN: .worktrees/keepmark is not removed"* ]] && [ -d "$repo/.worktrees/keepmark" ] && [ -f "$making/keepmark" ]'
out=$(mw NAME=keepmark 2>&1); rc=$?
check "a failed install and an undo that cannot remove the worktree: the next run removes it and makes it again" \
  '[ $rc -eq 0 ] && [[ $out == *"WARN: worktree: .worktrees/keepmark is half-made (a make was cut); removing it and making it again."* ]] && [[ $out != *"no change"* ]] && [ ! -e "$making/keepmark" ] && [ "$(printf "%s\n" "$out" | tail -1)" = "WORKTREE=$repo/.worktrees/keepmark" ]'

# A SIGKILL during the checkout of git worktree add: git leaves the worktree locked
# ("initializing"). git worktree remove --force refuses a locked worktree, and git worktree prune
# keeps its entry.
mw NAME=initlock >/dev/null 2>&1
echo initializing >"$repo/.git/worktrees/initlock/locked"
: >"$making/initlock"
out=$(mw NAME=initlock 2>&1); rc=$?
check "a half-made worktree that git locked (initializing): exit 0, it is made again, no lock and no marker stay" \
  '[ $rc -eq 0 ] && [[ $out == *"WARN: worktree: .worktrees/initlock is half-made"* ]] && [[ $out == *"==> .worktrees/initlock on the local branch initlock"* ]] && [ "$(printf "%s\n" "$out" | tail -1)" = "WORKTREE=$repo/.worktrees/initlock" ] && [ ! -e "$repo/.git/worktrees/initlock/locked" ] && [ ! -e "$making/initlock" ]'

# The lock: a make worktree that runs holds a flock for its NAME. A second make of the same NAME
# fails and does not change the worktree. After a SIGKILL of the first make, the lock is free and
# the next make removes the half-made worktree and makes it again.
live_wt="$repo/.worktrees/live"
: >"$tmp/cut-log"
cut_start "$tmp/live.out" CUT_HANG=1 NAME=live
wait_for "$tmp/cut-log" "install $live_wt"
out=$(mw NAME=live 2>&1); rc=$?
check "a make of the same NAME while a make runs: exit 1, a message that names the worktree, the worktree of the first make stays" \
  '[ $rc -ne 0 ] && [[ $out == *"scripts/worktree: another make worktree of NAME=live runs: it makes .worktrees/live."* ]] && [[ $out != *WARN* ]] && [ -d "$live_wt" ] && [ -f "$making/live" ] && [ -f "$live_wt/.env" ] && git -C "$repo" show-ref --verify --quiet refs/heads/live'
kill -KILL -- -"$cut_pid"; wait "$cut_pid" 2>/dev/null
out=$(mw NAME=live 2>&1); rc=$?
check "a make of the same NAME after a SIGKILL of the first make: the half-made worktree goes and is made again" \
  '[ $rc -eq 0 ] && [[ $out == *"WARN: worktree: .worktrees/live is half-made (a make was cut); removing it and making it again."* ]] && [[ $out == *"==> .worktrees/live on the local branch live"* ]] && [ ! -e "$making/live" ] && [ "$(printf "%s\n" "$out" | tail -1)" = "WORKTREE=$live_wt" ]'
# The same BRANCH under another NAME: the worktree of the branch is being made, and stays.
live_ha="$repo/.worktrees/live-ha"
cut_start "$tmp/live-ha.out" CUT_HANG=1 NAME=live-ha BRANCH=live-sb
wait_for "$tmp/cut-log" "install $live_ha"
out=$(mw NAME=live-hb BRANCH=live-sb 2>&1); rc=$?
check "a make of the same BRANCH under another NAME while a make runs: exit 1, a message that names that worktree, it stays" \
  '[ $rc -ne 0 ] && [[ $out == *"scripts/worktree: the branch live-sb is checked out in $live_ha, and another make worktree makes that worktree now."* ]] && [[ $out != *WARN* ]] && [ -d "$live_ha" ] && [ -f "$making/live-ha" ] && [ ! -e "$repo/.worktrees/live-hb" ] && [ "$(git -C "$live_ha" branch --show-current)" = live-sb ]'
kill -KILL -- -"$cut_pid"; wait "$cut_pid" 2>/dev/null
out=$(mw NAME=live-hb BRANCH=live-sb 2>&1); rc=$?
check "a make of the same BRANCH under another NAME after a SIGKILL of the first make: that worktree goes, .worktrees/<name> on the branch" \
  '[ $rc -eq 0 ] && [[ $out == *"WARN: worktree: $live_ha is half-made (a make was cut); removing it and making it again."* ]] && [ ! -e "$live_ha" ] && [ ! -e "$making/live-ha" ] && [ "$(git -C "$repo/.worktrees/live-hb" branch --show-current)" = live-sb ] && [ "$(printf "%s\n" "$out" | tail -1)" = "WORKTREE=$repo/.worktrees/live-hb" ]'

# No flock on the host: the script cannot tell a cut make from a make that runs, so a worktree
# with a marker makes the run fail with its path, and the worktree stays. noflock is a PATH of
# links to the commands of PATH, with no flock.
mkdir -p "$tmp/noflock"
IFS=: read -ra path_dirs <<<"$PATH"
for d in "${path_dirs[@]}"; do
  for f in "$d"/*; do
    n=${f##*/}
    [ -e "$f" ] && [ "$n" != flock ] && [ ! -e "$tmp/noflock/$n" ] && ln -s "$f" "$tmp/noflock/$n"
  done
done
mw NAME=nofl >/dev/null 2>&1
: >"$making/nofl"
out=$(PATH="$tmp/noflock" mw NAME=nofl 2>&1); rc=$?
check "no flock, a worktree with a marker: exit 1, a message with the path, the worktree and the marker stay" \
  '[ $rc -ne 0 ] && [[ $out == *"scripts/worktree: .worktrees/nofl has a making marker ($making/nofl), and flock is missing"* ]] && [[ $out != *WARN* ]] && [ -d "$repo/.worktrees/nofl" ] && [ -f "$making/nofl" ]'
mw NAME=nofl-h BRANCH=nofl-b >/dev/null 2>&1
: >"$making/nofl-h"
out=$(PATH="$tmp/noflock" mw NAME=nofl-t BRANCH=nofl-b 2>&1); rc=$?
check "no flock, the branch in a worktree with a marker: exit 1, a message with the path, that worktree stays" \
  '[ $rc -ne 0 ] && [[ $out == *"scripts/worktree: $repo/.worktrees/nofl-h has a making marker ($making/nofl-h), and flock is missing"* ]] && [[ $out != *WARN* ]] && [ -d "$repo/.worktrees/nofl-h" ] && [ -f "$making/nofl-h" ] && [ ! -e "$repo/.worktrees/nofl-t" ]'
rm -f "$making/nofl" "$making/nofl-h"
# No flock, a stale marker of a NAME whose dir is only the parent of a worktree: the marker can be
# of a make that runs, so it stays. The run fails, and the dir does not change.
mw NAME=nofp/x >/dev/null 2>&1
echo work >"$repo/.worktrees/nofp/x/work.txt"
: >"$making/nofp"
out=$(PATH="$tmp/noflock" mw NAME=nofp BRANCH=nofp-top 2>&1); rc=$?
check "no flock, a stale marker of a NAME whose dir is only the parent of a worktree: exit not 0, a message with the path, the work and the marker stay" \
  '[ $rc -ne 0 ] && [[ $out != *WARN* ]] && [[ $out != *WORKTREE=* ]] && [[ $out == *"scripts/worktree: .worktrees/nofp is not a worktree: git commands in it use the main checkout. It is only the parent of other worktrees: $repo/.worktrees/nofp/x."* ]] && [ "$(cat "$repo/.worktrees/nofp/x/work.txt" 2>/dev/null)" = work ] && [ -f "$making/nofp" ]'
rm -f "$making/nofp"

# Errors.
out=$(mw 2>&1); rc=$?
check "no NAME: exit 1 with a message" '[ $rc -ne 0 ] && [[ $out == *"NAME is required"* ]]'
out=$(mw NAME=bad BASE=no-such-ref 2>&1); rc=$?
check "a BASE that is not a ref: exit 1 with a message" '[ $rc -ne 0 ] && [[ $out == *"is not a commit"* ]] && [ ! -e "$repo/.worktrees/bad" ]'

out=$(mw NAME=../escape 2>&1); rc=$?
check "a NAME with '..': exit 1, nothing outside .worktrees/" '[ $rc -ne 0 ] && [[ $out == *"part"* ]] && [ ! -e "$repo/escape" ]'

[ $fails -eq 0 ] && echo "all passed" || { echo "$fails failed"; exit 1; }
