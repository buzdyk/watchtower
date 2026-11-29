#!/bin/bash
# Checks scripts/test-shell with fake tests in a temp dir: the cap, the bad caps, the blocks of output, the summary
# and the signals. Also checks the test script of package.json with a fake pnpm and a fake scripts/test-shell, and
# that the list of scripts/test-shell has each shell test of the repo.
set -u
cd "$(dirname "$0")/.."
fails=0

check() {
  if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi
}

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
# An outer SHELL_TEST_JOBS, for example of the scripts/test-shell that runs this test, must not reach the calls
# below: a call that needs a cap sets it.
unset SHELL_TEST_JOBS

# cap.sh DIR JOBS N: a test of a run of N tests with a cap of JOBS. It registers in DIR/run, and waits at most 5 s
# until min(JOBS, the tests not done yet) tests run. Then it adds the count of the running tests to DIR/counts, and
# moves to DIR/done. More than JOBS tests at a time show in DIR/counts. Fewer make the wait time out, and the test
# fails.
cat >"$tmp/cap.sh" <<'EOF'
touch "$1/run/$$"
for ((i = 0; i < 500; i++)); do
  running=$(ls "$1/run" | wc -l) done=$(ls "$1/done" | wc -l)
  want=$(($3 - done < $2 ? $3 - done : $2))
  [ "$running" -ge "$want" ] && break
  sleep 0.01
done
echo "$running" >>"$1/counts"; mv "$1/run/$$" "$1/done/$$"
[ "$running" -ge "$want" ]
EOF
# max_running JOBS N: runs N cap tests with SHELL_TEST_JOBS=JOBS (JOBS "unset": not set), and prints the most tests
# that ran at a time.
max_running() {
  local dir; dir=$(mktemp -d "$tmp/cap.XXXX"); mkdir "$dir/run" "$dir/done"
  local i list=() cap=${1/#unset/}
  for ((i = 0; i < $2; i++)); do list+=("bash $tmp/cap.sh $dir ${cap:-4} $2"); done
  if [ "$1" = unset ]; then
    scripts/test-shell "${list[@]}" >/dev/null || return 1
  else
    SHELL_TEST_JOBS=$1 scripts/test-shell "${list[@]}" >/dev/null || return 1
  fi
  [ "$(wc -l <"$dir/counts")" = "$2" ] && sort -n "$dir/counts" | tail -n 1 | tr -d ' '
}
check "SHELL_TEST_JOBS not set: at most 4 tests at a time" '[ "$(max_running unset 8)" = 4 ]'
check "SHELL_TEST_JOBS empty: at most 4 tests at a time" '[ "$(max_running "" 8)" = 4 ]'
check "SHELL_TEST_JOBS=2: at most 2 tests at a time" '[ "$(max_running 2 5)" = 2 ]'
check "SHELL_TEST_JOBS=1: 1 test at a time" '[ "$(max_running 1 3)" = 1 ]'

for value in 0 -1 abc 2x " 3"; do
  check "SHELL_TEST_JOBS=\"$value\": exit 2 with an error that names it, and no test runs" \
    'err=$(SHELL_TEST_JOBS=$value scripts/test-shell "touch $tmp/ran" 2>&1 >/dev/null); [ "$?" = 2 ] &&
     grep -qF "SHELL_TEST_JOBS must be a positive integer, not \"$value\"" <<<"$err" && [ ! -e "$tmp/ran" ]'
done

# Two tests that print at the same time: the output of each is one block after its head.
out=$(scripts/test-shell "echo a1; sleep 0.2; echo a2; exit 3" "sleep 0.1; echo b1; sleep 0.2; echo b2"); rc=$?
check "a block has the name, the exit code and the time of the test, then its output" \
  'grep -A 2 -F "=== echo a1; sleep 0.2; echo a2; exit 3 (exit 3, " <<<"$out" | tail -n 2 | tr "\n" / | grep -qxF "a1/a2/" &&
   grep -qE "^=== echo a1; sleep 0.2; echo a2; exit 3 \(exit 3, [0-9]{1,3}\.[0-9]s\)$" <<<"$out"'
check "the outputs of two tests do not mix" \
  'grep -A 2 -F "=== sleep 0.1; echo b1; sleep 0.2; echo b2 (exit 0, " <<<"$out" | tail -n 2 | tr "\n" / | grep -qxF "b1/b2/"'
check "a failed test: exit 1, and the summary lists it" \
  '[ "$rc" = 1 ] && grep -qxF "FAIL echo a1; sleep 0.2; echo a2; exit 3 (exit 3)" <<<"$out" && [ "$(grep -c "^FAIL " <<<"$out")" = 1 ]'

out=$(scripts/test-shell "exit 4" true "echo x >&2; exit 5"); rc=$?
check "two failed tests: the summary lists both" \
  '[ "$rc" = 1 ] && grep -qxF "FAIL exit 4 (exit 4)" <<<"$out" && grep -qxF "FAIL echo x >&2; exit 5 (exit 5)" <<<"$out" &&
   [ "$(grep -c "^FAIL " <<<"$out")" = 2 ] && grep -qE "^=== shell tests: 3 run, 2 failed, [0-9]{1,3}\.[0-9]s, at most 4 at a time$" <<<"$out"'
check "stderr goes to the block of the test" 'grep -A 1 -F "=== echo x >&2; exit 5 (exit 5, " <<<"$out" | grep -qxF x'
check "all tests pass: exit 0, and no FAIL line" \
  'out=$(scripts/test-shell true "echo ok"); [ "$?" = 0 ] && ! grep -q "^FAIL" <<<"$out"'

# A test can trap INT and QUIT: scripts/test-shell does not start it with them ignored.
check "a test that traps INT and gets INT: its trap runs" \
  'scripts/test-shell "trap '"'"'exit 7'"'"' INT; kill -INT \$\$; sleep 1" | grep -qF "=== trap '"'"'exit 7'"'"' INT; kill -INT \$\$; sleep 1 (exit 7, "'

# A bash where wait -n -p gives no pid (as bash 5.0 does) must not make the script loop: exit 2 with an error.
echo 'wait() { [ "$1" = -n ] && return 2; builtin wait "$@"; }' >"$tmp/wait.sh"
check "wait -n -p gives no pid: exit 2 with an error, and no loop" \
  'err=$(BASH_ENV=$tmp/wait.sh SHELL_TEST_JOBS=1 timeout 5 scripts/test-shell true true 2>&1 >/dev/null); [ "$?" = 2 ] &&
   grep -qF "wait -n -p gave no pid (exit 2)" <<<"$err"'

# A test that a signal stops while scripts/test-shell runs the awk of block for another test: bash must not remove
# its job before wait gives its pid. The first awk waits until the killer test wrote its pid to DIR/pid and died.
# The killer test waits until that awk runs, then sends KILL to itself.
kdir=$(mktemp -d "$tmp/kill.XXXX")
cat >"$tmp/awk.sh" <<EOF
awk() {
  local i p
  if [ ! -e $kdir/inawk ]; then
    touch $kdir/inawk
    for ((i = 0; i < 200; i++)); do [ -s $kdir/pid ] && break; sleep 0.01; done
    p=\$(cat $kdir/pid)
    for ((i = 0; i < 200; i++)); do [ ! -e /proc/\$p ] || grep -q '^State:.Z' /proc/\$p/status 2>/dev/null && break; sleep 0.01; done
  fi
  command awk "\$@"
}
EOF
killer="echo \$\$ >$kdir/pid; for ((i = 0; i < 200; i++)); do [ -e $kdir/inawk ] && break; sleep 0.01; done; kill -KILL \$\$"
out=$(BASH_ENV=$tmp/awk.sh SHELL_TEST_JOBS=2 timeout 10 scripts/test-shell true "$killer" "touch $kdir/queued" 2>&1); rc=$?
check "a test stops by KILL while the script prints a block: exit 137, the report of KILL in its block and not outside the blocks, exit 1, the other tests run" \
  '[ "$rc" = 1 ] && [ "$(grep -c Killed <<<"$out")" = 1 ] && grep -qF "=== $killer (exit 137, " <<<"$out" &&
   grep -qF "=== true (exit 0, " <<<"$out" && grep -A 1 -F "=== $killer (exit 137, " <<<"$out" | tail -n 1 | grep -q Killed &&
   [ -e "$kdir/queued" ] &&
   grep -qxF "FAIL $killer (exit 137)" <<<"$out"'

# long.sh DIR: a test that starts a child that writes its pid to DIR/child.<pid>, prints a marker, and writes its pid.
# On TERM, it waits 0.1 s, prints "term <pid>", touches DIR/term.<pid> and exits: a script that does not wait for
# the end of the test prints its block before the line. Only a TERM to the process group of the test stops the
# child. The test and its child end after 20 s: the scripts/test-shell of stop has its own process group, and a
# stop of this test does not reach it.
cat >"$tmp/long.sh" <<'EOF'
trap 'sleep 0.1; echo "term $$"; touch "$1/term.$$"; exit 143' TERM
sleep 20 & echo $! >"$1/child.$$"
echo "marker $$"
echo $$ >"$1/pid.$$"
for ((i = 0; i < 400; i++)); do sleep 0.05; done
EOF
# alive PID: the process PID runs and is not a zombie.
alive() { local s; s=$(ps -o stat= -p "$1") && [[ $s != Z* ]]; }
# stop SIGNAL: starts scripts/test-shell with 2 long tests and 1 test in the queue (SHELL_TEST_JOBS=2), sends
# SIGNAL to it when the 2 long tests run, and prints its exit code and its dir. Job control (set -m) and
# env --default-signal keep HUP, INT and QUIT on in the job, also when the parent of this test ignores them. When
# the script does not exit in 10 s, the exit code is "timeout", and the processes of the stop get KILL.
stop() {
  local dir; dir=$(mktemp -d "$tmp/stop.XXXX")
  set -m
  SHELL_TEST_JOBS=2 env --default-signal=HUP,INT,QUIT scripts/test-shell "bash $tmp/long.sh $dir" \
    "bash $tmp/long.sh $dir" "touch $dir/queued" >"$dir/out" 2>&1 &
  local pid=$! i
  set +m
  for ((i = 0; i < 100; i++)); do [ "$(ls "$dir" | grep -c '^pid\.')" = 2 ] && break; sleep 0.05; done
  kill -"$1" "$pid"
  for ((i = 0; i < 200; i++)); do alive "$pid" || break; sleep 0.05; done
  if alive "$pid"; then
    kill -KILL -- "-$pid" $(cat "$dir"/pid.* "$dir"/child.* 2>/dev/null) 2>/dev/null
    wait "$pid"
    echo "timeout $dir"
    return
  fi
  wait "$pid"
  echo "$? $dir"
}
# stopped SIGNAL RC DIR: the stop by SIGNAL exited RC, not 0. Each running test got TERM and ended, and its child
# ended. The output has the block of each running test, with its marker and its line of TERM. No queued test
# started.
stopped() {
  local p i
  [ "$2" != 0 ] && [ "$2" != timeout ] && [ "$(ls "$3" | grep -c '^term\.')" = 2 ] && [ ! -e "$3/queued" ] || return 1
  for p in $(cat "$3"/pid.*); do ! alive "$p" && grep -qxF "marker $p" "$3/out" && grep -qxF "term $p" "$3/out" || return 1; done
  [ "$(grep -cF "=== bash $tmp/long.sh $3 (stopped by $1, " "$3/out")" = 2 ] || return 1
  for p in $(cat "$3"/child.*); do
    for ((i = 0; i < 40; i++)); do alive "$p" || break; sleep 0.05; done
    ! alive "$p" || return 1
  done
}
for signal in HUP INT QUIT TERM; do
  read -r rc dir < <(stop "$signal")
  check "$signal: exit not 0, each running test and its child end, the output has the block of each, no queued test starts" \
    'stopped "$signal" "$rc" "$dir"'
  kill -KILL $(cat "$dir"/child.*) 2>/dev/null
done
read -r rc dir < <(trap '' INT; stop INT)
check "INT, with INT ignored in the parent of this test: the same stop" 'stopped INT "$rc" "$dir"'
kill -KILL $(cat "$dir"/child.*) 2>/dev/null

# The test script of package.json, with a fake pnpm and a fake scripts/test-shell. The fake pnpm prints its args and
# VITEST_MAX_WORKERS, sleeps PNPM_SLEEP seconds (default 0), touches pnpm-done and exits PNPM_RC. The fake
# scripts/test-shell touches ran, also touches after when pnpm-done is there, and exits SHELL_RC. The order check
# needs the real wait of PNPM_SLEEP: only a pnpm that runs for a time can show that the shell tests do not start
# before it ends. A handshake does not remove the wait: a pnpm that waits for a marker of the shell tests waits
# to its limit when the order is correct.
mkdir -p "$tmp/pkg/bin" "$tmp/pkg/scripts"
printf '#!/bin/sh\necho "args=$*"\necho "workers=$VITEST_MAX_WORKERS"\nsleep "${PNPM_SLEEP:-0}"\ntouch pnpm-done\nexit "$PNPM_RC"\n' \
  >"$tmp/pkg/bin/pnpm"
printf '#!/bin/sh\ntouch ran\n[ -e pnpm-done ] && touch after\nexit "$SHELL_RC"\n' >"$tmp/pkg/scripts/test-shell"
chmod +x "$tmp/pkg/bin/pnpm" "$tmp/pkg/scripts/test-shell"
script=$(node -p 'require("./package.json").scripts.test')
# run_script PNPM_RC SHELL_RC [VITEST_MAX_WORKERS]: runs the script with sh, and prints its output and its exit code.
run_script() {
  (
    cd "$tmp/pkg" && rm -f ran pnpm-done after
    export PATH="$tmp/pkg/bin:$PATH" PNPM_RC=$1 SHELL_RC=$2
    if [ $# = 2 ]; then unset VITEST_MAX_WORKERS; else export VITEST_MAX_WORKERS=$3; fi
    sh -c "$script"; echo "rc=$?"
    [ -e ran ] && echo "shell ran"
    [ -e after ] && echo "shell ran after pnpm"
  )
}
check "pnpm test: VITEST_MAX_WORKERS not set gives 2 workers" 'run_script 0 0 | grep -qxF workers=2'
check "pnpm test: VITEST_MAX_WORKERS empty gives 2 workers" 'run_script 0 0 "" | grep -qxF workers=2'
check "pnpm test: VITEST_MAX_WORKERS=6 gives 6 workers" 'run_script 0 0 6 | grep -qxF workers=6'
check "pnpm test: pnpm runs the test script of each package but the specs, 2 packages at a time" \
  'run_script 0 0 | grep -qxF "args=-r --filter !@watchtower/specs --workspace-concurrency=2 test"'
check "pnpm test: the shell tests start after vitest ends" 'PNPM_SLEEP=0.2 run_script 0 0 | grep -qxF "shell ran after pnpm"'
check "pnpm test: both parts pass: exit 0" 'out=$(run_script 0 0); grep -qxF rc=0 <<<"$out" && grep -qxF "shell ran" <<<"$out"'
check "pnpm test: vitest fails: the shell tests run, exit 1" \
  'out=$(run_script 1 0); grep -qxF rc=1 <<<"$out" && grep -qxF "shell ran" <<<"$out"'
check "pnpm test: a shell test fails: exit 1" 'run_script 0 1 | grep -qxF rc=1'

# The list of scripts/test-shell: each shell test of the repo, the longest first, and test/make.sh with
# WATCHTOWER_RUN=1. The shell tests are test/*.sh and packages/*/test/*.sh, without the stubs.
list=$(sed -n '/^tests=(/,/^)/p' scripts/test-shell)
for t in test/*.sh packages/*/test/*.sh; do
  case $t in test/stub-*.sh) continue ;; esac
  check "the list has $t" 'grep -qE "^  \"(WATCHTOWER_RUN=1 )?bash $t\"$" <<<"$list"'
done
check "the list starts with test/worktree.sh, then test/make.sh with WATCHTOWER_RUN=1" \
  '[ "$(sed -n 2,3p <<<"$list" | tr -d "\"" | sed "s/^ *//" | tr "\n" /)" = "bash test/worktree.sh/WATCHTOWER_RUN=1 bash test/make.sh/" ]'

[ "$fails" = 0 ]
