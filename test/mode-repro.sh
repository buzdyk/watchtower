#!/bin/bash
# Checks scripts/mode-repro in a temp dir: a candidate that cannot run or does no rewrite is an
# error, not a drop, a chmod that never gives 755 does not loop forever, and the watcher check
# counts only the worktrees that git can read. Few loops keep the test fast.
set -u
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
fails=0

check() {
  if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi
}

export CHMOD_LOOPS=2 EDIT_LOOPS=3 WATCHTOWER_REPO="$tmp/no-clone"
mkdir "$tmp/dir"
# repro runs the script with the PATH in $1 (default: the PATH of the test).
timeout=$(command -v timeout)
repro() {
  out=$(PATH="${1:-$PATH}" "$timeout" 30 "$BASH" scripts/mode-repro "$tmp/dir" 2>&1)
  rc=$?
  left=$(find "$tmp/dir" -maxdepth 1 -name 'mode-repro.*' | wc -l)
}

# fs.chmodSync of node fails each time: no file of the edit candidate is 755 at the start.
printf 'require("fs").chmodSync = () => { throw Object.assign(new Error("EPERM"), { code: "EPERM" }); };\n' \
  >"$tmp/no-chmod.js"
NODE_OPTIONS="--require $tmp/no-chmod.js" repro
check "a chmod that never gives 755 stops in time" '[ $rc -ne 124 ]'
check "the edit candidate counts each try as start not 755, not as a drop" \
  '[[ $out == *"edit    not 755 after rewrite 0/0, failed calls 0, start not 755 30"* ]] &&
    [[ $out != *dropped* ]] && [[ $out != *"no drop"* ]]'
check "an edit candidate with no rewrite is an error, exit 2" \
  '[ $rc -eq 2 ] && [[ $out == *"the edit candidate did no rewrite"* ]]'
check "the temp dir is gone after the run" '[ "$left" -eq 0 ]'

# fs.openSync of node fails for the temp file of each rewrite: no rewrite gets to the rename.
printf '%s\n' 'const fs = require("fs"), open = fs.openSync;' \
  'fs.openSync = (p, ...a) => { if (String(p).endsWith(".tmp")) throw Object.assign(new Error("EACCES"), { code: "EACCES" }); return open(p, ...a); };' \
  >"$tmp/no-open.js"
NODE_OPTIONS="--require $tmp/no-open.js" repro
check "an edit candidate whose rewrites all fail is an error, exit 2, not a drop" \
  '[ $rc -eq 2 ] && [[ $out == *"rewrite 0/0, failed calls 30,"* ]] && [[ $out != *dropped* ]] && [[ $out != *"no drop"* ]]'
check "the temp dir is gone after the failed rewrites" '[ "$left" -eq 0 ]'

# A sed that fails: sed -i is an error, exit 2.
mkdir "$tmp/no-sed"
printf '#!/bin/sh\nexit 1\n' >"$tmp/no-sed/sed"
"$(command -v chmod)" +x "$tmp/no-sed/sed"
repro "$tmp/no-sed:$PATH"
check "a sed -i that fails is an error, exit 2" '[ $rc -eq 2 ] && [[ $out == *"sed -i cannot run"* ]]'

# A chmod that changes no mode: the file of sed -i is not 755 at the start.
mkdir "$tmp/stub"
printf '#!/bin/sh\nexit 1\n' >"$tmp/stub/chmod"
"$(command -v chmod)" +x "$tmp/stub/chmod"
repro "$tmp/stub:$PATH"
check "sed -i counts a file that is not 755 at the start as start not 755, not as a drop" \
  '[[ $out == *"sed -i  start not 755 after 10 tries"* ]] && [[ $out != *"sed -i  755 ->"* ]]'

# A PATH with the tools of the script, but no node.
mkdir "$tmp/bin"
for t in mktemp stat seq chmod sed mkdir grep rm git; do ln -s "$(command -v "$t")" "$tmp/bin/$t"; done
repro "$tmp/bin"
check "an edit candidate without node is an error, exit 2" '[ $rc -eq 2 ] && [[ $out == *"the edit candidate cannot run"* ]]'
check "an edit candidate without node is not a drop" '[[ $out != *dropped* ]]'
check "the temp dir is gone after the error" '[ "$left" -eq 0 ]'

# The watcher check in a clone: no worktree, then a worktree with a mode change, a stale dir with
# no .git, and a worktree whose .git file points to a gitdir that is gone. As in the real layout,
# .worktrees is in the clone: git -C in the stale dir reads the clone.
git init -q "$tmp/clone" && mkdir "$tmp/clone/.worktrees"
WATCHTOWER_REPO="$tmp/clone" repro
check "the watcher counts no worktree when .worktrees is empty" \
  '[[ $out == *"change: 0/0, git diff failed 0"* ]]'
w="$tmp/clone/.worktrees/w"
git init -q "$w" && printf '#!/bin/sh\n' >"$w/run" && chmod 755 "$w/run" &&
  git -C "$w" add run && git -C "$w" -c user.name=t -c user.email=t@t commit -qm run && chmod 644 "$w/run"
mkdir "$tmp/clone/.worktrees/stale" "$tmp/clone/.worktrees/gone"
echo "gitdir: $tmp/clone/.git/worktrees/gone" >"$tmp/clone/.worktrees/gone/.git"
WATCHTOWER_REPO="$tmp/clone" repro
check "the watcher finds a 100755 => 100644 change, skips a dir with no .git, and counts a failed git diff apart" \
  '[[ $out == *"change: 1/1, git diff failed 1"* ]] && [[ $out != *stale* ]]'

[ $fails -eq 0 ] && echo "all passed" || { echo "$fails failed"; exit 1; }
