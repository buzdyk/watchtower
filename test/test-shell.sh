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

# cap.sh DIR: a test that is in DIR/run for 0.3s, and then adds the count of the running tests to DIR/counts.
cat >"$tmp/cap.sh" <<'EOF'
touch "$1/run/$$"; sleep 0.3; ls "$1/run" | wc -l >>"$1/counts"; rm "$1/run/$$"
EOF
# max_running JOBS N: runs N cap tests with SHELL_TEST_JOBS=JOBS (no JOBS: not set), and prints the most tests
# that ran at a time.
max_running() {
  local dir; dir=$(mktemp -d "$tmp/cap.XXXX"); mkdir "$dir/run"
  local i list=()
  for ((i = 0; i < $2; i++)); do list+=("bash $tmp/cap.sh $dir"); done
  if [ -z "$1" ]; then
    env -u SHELL_TEST_JOBS scripts/test-shell "${list[@]}" >/dev/null || return 1
  else
    SHELL_TEST_JOBS=$1 scripts/test-shell "${list[@]}" >/dev/null || return 1
  fi
  [ "$(wc -l <"$dir/counts")" = "$2" ] && sort -n "$dir/counts" | tail -n 1 | tr -d ' '
}
check "SHELL_TEST_JOBS not set: at most 4 tests at a time" '[ "$(max_running "" 8)" = 4 ]'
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
   grep -qE "^=== echo a1; sleep 0.2; echo a2; exit 3 \(exit 3, 0\.[0-9]s\)$" <<<"$out"'
check "the outputs of two tests do not mix" \
  'grep -A 2 -F "=== sleep 0.1; echo b1; sleep 0.2; echo b2 (exit 0, " <<<"$out" | tail -n 2 | tr "\n" / | grep -qxF "b1/b2/"'
check "a failed test: exit 1, and the summary lists it" \
  '[ "$rc" = 1 ] && grep -qxF "FAIL echo a1; sleep 0.2; echo a2; exit 3 (exit 3)" <<<"$out" && [ "$(grep -c "^FAIL " <<<"$out")" = 1 ]'

out=$(scripts/test-shell "exit 4" true "echo x >&2; exit 5"); rc=$?
check "two failed tests: the summary lists both" \
  '[ "$rc" = 1 ] && grep -qxF "FAIL exit 4 (exit 4)" <<<"$out" && grep -qxF "FAIL echo x >&2; exit 5 (exit 5)" <<<"$out" &&
   [ "$(grep -c "^FAIL " <<<"$out")" = 2 ] && grep -qE "^=== shell tests: 3 run, 2 failed, [0-9]+\.[0-9]s, at most 4 at a time$" <<<"$out"'
check "stderr goes to the block of the test" 'grep -A 1 -F "=== echo x >&2; exit 5 (exit 5, " <<<"$out" | grep -qxF x'
check "all tests pass: exit 0, and no FAIL line" \
  'out=$(scripts/test-shell true "echo ok"); [ "$?" = 0 ] && ! grep -q "^FAIL" <<<"$out"'

# long.sh DIR: a test that writes its pid, and on TERM touches DIR/term.<pid> and exits.
cat >"$tmp/long.sh" <<'EOF'
trap 'touch "$1/term.$$"; exit 143' TERM
echo $$ >"$1/pid.$$"
while :; do sleep 0.05; done
EOF
# stop SIGNAL: starts scripts/test-shell with 2 long tests and 1 test in the queue (SHELL_TEST_JOBS=2), sends
# SIGNAL to it when the 2 long tests run, and prints its exit code. Job control (set -m) keeps INT on in the job.
stop() {
  local dir; dir=$(mktemp -d "$tmp/stop.XXXX")
  set -m
  SHELL_TEST_JOBS=2 scripts/test-shell "bash $tmp/long.sh $dir" "bash $tmp/long.sh $dir" "touch $dir/queued" \
    >/dev/null 2>&1 &
  local pid=$! i
  set +m
  for ((i = 0; i < 100; i++)); do [ "$(ls "$dir" | grep -c '^pid\.')" = 2 ] && break; sleep 0.05; done
  kill -"$1" "$pid"
  wait "$pid"
  echo "$? $dir"
}
for signal in INT TERM; do
  read -r rc dir < <(stop "$signal")
  check "$signal: exit not 0, each running test gets TERM and ends, and no queued test starts" \
    '[ "$rc" != 0 ] && [ "$(ls "$dir" | grep -c "^term\.")" = 2 ] && [ ! -e "$dir/queued" ] &&
     for p in $(cat "$dir"/pid.*); do ! kill -0 "$p" 2>/dev/null || exit 1; done'
done

# The test script of package.json, with a fake pnpm that prints VITEST_MAX_WORKERS and exits PNPM_RC, and a fake
# scripts/test-shell that touches ran and exits SHELL_RC.
mkdir -p "$tmp/pkg/bin" "$tmp/pkg/scripts"
printf '#!/bin/sh\necho "workers=$VITEST_MAX_WORKERS"\nexit "$PNPM_RC"\n' >"$tmp/pkg/bin/pnpm"
printf '#!/bin/sh\ntouch ran\nexit "$SHELL_RC"\n' >"$tmp/pkg/scripts/test-shell"
chmod +x "$tmp/pkg/bin/pnpm" "$tmp/pkg/scripts/test-shell"
script=$(node -p 'require("./package.json").scripts.test')
# run_script PNPM_RC SHELL_RC [VITEST_MAX_WORKERS]: runs the script with sh, and prints its output and its exit code.
run_script() {
  (
    cd "$tmp/pkg" && rm -f ran
    export PATH="$tmp/pkg/bin:$PATH" PNPM_RC=$1 SHELL_RC=$2
    if [ $# = 2 ]; then unset VITEST_MAX_WORKERS; else export VITEST_MAX_WORKERS=$3; fi
    sh -c "$script"; echo "rc=$?"
    [ -e ran ] && echo "shell ran"
  )
}
check "pnpm test: VITEST_MAX_WORKERS not set gives 2 workers" 'run_script 0 0 | grep -qxF workers=2'
check "pnpm test: VITEST_MAX_WORKERS empty gives 2 workers" 'run_script 0 0 "" | grep -qxF workers=2'
check "pnpm test: VITEST_MAX_WORKERS=6 gives 6 workers" 'run_script 0 0 6 | grep -qxF workers=6'
check "pnpm test: both parts pass: exit 0" 'out=$(run_script 0 0); grep -qxF rc=0 <<<"$out" && grep -qxF "shell ran" <<<"$out"'
check "pnpm test: vitest fails: the shell tests run, exit 1" \
  'out=$(run_script 1 0); grep -qxF rc=1 <<<"$out" && grep -qxF "shell ran" <<<"$out"'
check "pnpm test: a shell test fails: exit 1" 'run_script 0 1 | grep -qxF rc=1'

# The list of scripts/test-shell: each shell test of the repo, the longest first, with the env of the old chain.
list=$(sed -n '/^tests=(/,/^)/p' scripts/test-shell)
for t in test/*.sh packages/runner/test/*.sh; do
  case $t in test/stub-*.sh) continue ;; esac
  check "the list has $t" 'grep -qE "^  \"(WATCHTOWER_RUN=1 )?bash $t\"$" <<<"$list"'
done
check "the list starts with test/worktree.sh, then test/make.sh with WATCHTOWER_RUN=1" \
  '[ "$(sed -n 2,3p <<<"$list" | tr -d "\"" | sed "s/^ *//" | tr "\n" /)" = "bash test/worktree.sh/WATCHTOWER_RUN=1 bash test/make.sh/" ]'

[ "$fails" = 0 ]
