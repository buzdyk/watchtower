#!/bin/bash
# Checks the runner targets of the Makefile with a stub runner and a fake API, and the network
# prune and compose calls of up and down and the calls of make prune with a stub docker. The real docker is not used.
set -u
# The test runs in a session of its own, so a signal of the stop to a group or a session of the test
# cannot get to the shell that called it (WT-495).
# setsid forks when the caller is a group leader, so a signal of the caller, such as a timeout, gets
# only to setsid. The shell of the caller sends the signal on to the test: its trap stops the stubs.
if [ "$(ps -o sid= -p $$ | tr -d ' ')" != "$$" ]; then
  setsid -w bash "$0" "$@" & test=$!
  trap 'kill -TERM "$test" 2>/dev/null' INT TERM HUP
  while :; do wait "$test"; rc=$?; kill -0 "$test" 2>/dev/null || exit $rc; done
fi
cd "$(dirname "$0")/.."
# MAX_RUNS of the shell does not set --max-runs: the checks below set it only where they test it.
# A run of the runner has WATCHTOWER_RUN in its env, and with it no runner starts. The checks
# below set it only where they test it. pnpm test runs this file with the marker.
# WORKTREE_RUNNER=1 in the shell starts a runner in a worktree. The checks below set it only where
# they test it.
# The prune checks use the default NET_GRACE of 300 s and PRUNE_AGE of 72h, not the values of the shell.
# STUB_DELAY of the shell does not delay each stub: the checks below set it only where they test it.
# DRAIN and DRAIN_EXIT of the shell do not skip or stop the drain: the checks below set them only where they test them.
# WATCHTOWER_TEAM of the shell does not set the team of the runner: the checks below set it only where they test it.
unset WATCHTOWER_RUN WORKTREE_RUNNER NET_GRACE PRUNE_AGE STUB_DELAY MAX_RUNS WATCHTOWER_TEAM DRAIN DRAIN_EXIT
tmp=$(mktemp -d)
mkdir -p "$tmp/docker/ps" "$tmp/docker/created" "$tmp/docker/containers" && : > "$tmp/docker/networks" && mkdir -p "$tmp/seed"
fails=0

# The fake API returns four running runs: one without an issue, one without a kind and an ops run.
# It also returns a done run, as an api without the status filter does. It listens on port 0: the kernel
# gives a free port, and the fake API writes it to $tmp/api.port. A rename makes the write atomic.
# Under /slow, it answers the same runs after 2 s. Under /error, it answers 500. Other paths get [].
node -e '
require("http").createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  const runs = JSON.stringify([
    { id: "r-1", issue: "WT-1", kind: "dev", status: "running" },
    { id: "r-2", issue: null, kind: "scoping", status: "running" },
    { id: "r-3", issue: "WT-3", kind: null, status: "running" },
    { id: "r-4", issue: "WT-4", kind: "scoping", status: "done" },
    { id: "r-5", issue: null, kind: "ops", status: "running" },
  ]);
  if (req.url === "/slow/runs?status=running") setTimeout(() => res.end(runs), 2000);
  else if (req.url === "/error/runs?status=running") { res.statusCode = 500; res.end("{}"); }
  else res.end(req.url === "/runs?status=running" ? runs : "[]");
}).listen(0, function () {
  const fs = require("fs");
  fs.writeFileSync(process.argv[1] + ".tmp", String(this.address().port));
  fs.renameSync(process.argv[1] + ".tmp", process.argv[1]);
});' "$tmp/api.port" &
api=$!

# Kills the stubs that the test started outside make, with their sessions: they lead their own sessions.
# The marker of a stub of the checkout is $tmp, and of a stub of a worktree it is $tmp/wt.
kill_stubs() {
  for pid in $(pgrep -f "^sh test/stub-runner.sh $tmp(/wt)?( |$)"); do pkill -KILL -s "$pid" 2>/dev/null; done
}
cleanup() {
  pid=$(cat "$tmp/runner.pid" 2>/dev/null) && pkill -KILL -s "$pid" 2>/dev/null
  kill_stubs
  for pid in $(pgrep -f "^sh test/stub-supervisor.sh $tmp( |$)"); do
    pkill -KILL -s "$(ps -o sid= -p "$pid" | tr -d ' ')" 2>/dev/null; kill -KILL "$pid" 2>/dev/null
  done
  # The loops and the handovers of the supervisor lead their own sessions.
  for pid in $(pgrep -f "supervisor-loop sh test/stub-supervisor.sh $tmp( |$)") $(pgrep -f "$tmp/supervisor-handover.pid"); do
    pkill -KILL -s "$pid" 2>/dev/null
  done
  kill -KILL "$(cat "$tmp/sibling" 2>/dev/null)" 2>/dev/null
  for pid in $(cat "$tmp/standins" 2>/dev/null); do pkill -KILL -s "$pid" 2>/dev/null; done
  kill "$api" 2>/dev/null
  rm -rf "$tmp"
}
trap cleanup EXIT
# Bash does not run the EXIT trap when a signal stops it: a timeout of the run then leaves the stubs.
trap 'exit 130' INT; trap 'exit 143' TERM HUP

# The runner package of the checkout of the test, and of a worktree of it. RUNNER_CWD points the stop at
# the first, so the test does not stop a runner of this checkout. The stubs run their child in STUB_CWD.
checkout="$tmp/checkout"
mkdir -p "$checkout/packages/runner" "$checkout/.worktrees/wt-1/packages/runner"
export STUB_CWD="$checkout/packages/runner"

# The checkout of the test can be a worktree. m runs as the primary checkout unless WORKTREE=1.
# The fake API answers at once. LIST_TIMEOUT=30 keeps the list under load (WT-510).
m() {
  make --no-print-directory DATA="$tmp" RUNNER_CWD="$checkout/packages/runner" WATCHTOWER_API_URL="http://localhost:$port" WORKTREE= \
    DOCKER="sh test/stub-docker.sh $tmp/docker" RUNNER="sh test/stub-runner.sh $tmp ${STUB:-}" SUPERVISOR="sh test/stub-supervisor.sh $tmp" \
    SEED="sh test/stub-seed.sh $tmp/seed" DRAIN_RUNNER="sh test/stub-drain.sh $tmp" RUNNER_PACKAGE="sh test/stub-pack.sh $tmp" \
    STOP_TIMEOUT=1 SUPERVISOR_STOP_TIMEOUT=1 LIST_TIMEOUT=30 "$@"
}
# A third argument is a command whose output a failed check prints: the values that the check read.
check() {
  if eval "$2"; then echo "ok   $1"; else echo "FAIL $1${3:+ ($(eval "$3"))}"; fails=$((fails + 1)); fi
}
alive() { kill -0 "$1" 2>/dev/null; }
# The stub runners of this test run only: other checkouts and other runs of this test have other markers.
stubs() { pgrep -f "^sh test/stub-runner.sh $tmp( |$)" | wc -l; }
# Waits up to 3 s for a line in the runner log.
logged() { for _ in $(seq 30); do grep -q "$1" "$tmp/runner.log" 2>/dev/null && return 0; sleep 0.1; done; return 1; }
session_count() { pgrep -s "$1" | wc -l; }

# Waits up to 3 s for the port of the fake API. Without it, each check below fails: stop here.
for _ in $(seq 30); do [ -s "$tmp/api.port" ] && break; sleep 0.1; done
port=$(cat "$tmp/api.port" 2>/dev/null)
if [[ ! $port =~ ^[0-9]+$ ]]; then echo "the fake API did not write its port to $tmp/api.port in 3 s"; exit 1; fi
out=$(node -e 'fetch(process.argv[1]).then((r) => r.json()).then((runs) => console.log(runs.map((r) => r.id).join(" ")))' \
  "http://localhost:$port/runs?status=running" 2>&1)
check "the fake API answers /runs?status=running on the port that the test read" '[ "$out" = "r-1 r-2 r-3 r-4 r-5" ]'

# A process can exit between the cwd check and the read of its cmdline. The fake proc dir has a pid
# with a cwd and no cmdline, and a pid of a runner.
mkdir -p "$tmp/proc/101" "$tmp/proc/102"
ln -s "$checkout/packages/runner" "$tmp/proc/101/cwd"
ln -s "$checkout/packages/runner" "$tmp/proc/102/cwd"
printf 'node\0cli.ts\0serve\0' > "$tmp/proc/102/cmdline"
out=$(m PROC="$tmp/proc" -f Makefile -f - pids <<<'pids: ; @$(runner_pids)' 2>"$tmp/pids.err")
check "runner_pids skips a pid with no cmdline, with no error" '[ "$out" = 102 ] && [ ! -s "$tmp/pids.err" ]'

out=$(m runner)
first=$(cat "$tmp/runner.pid")
check "runner starts and writes its pid" 'alive "$first" && [[ $out == *"runner: $first"* ]]'
check "the runner leads a new session" '[ "$(ps -o sid= -p "$first" | tr -d " ")" = "$first" ]'
check "the runner has no controlling terminal" '[ "$(ps -o tty= -p "$first" | tr -d " ")" = "?" ]'

out=$(m runner)
second=$(cat "$tmp/runner.pid")
check "a restart lists the running runs" '[[ $out == *"r-1 WT-1 dev"* ]]'
check "a run without an issue shows no issue, not null" '[[ $out == *"r-2 no issue scoping"* && $out != *null* ]]'
check "a run without a kind shows from status" '[[ $out == *"r-3 WT-3 from status"* ]]'
check "a restart lists no run that is not running" '[[ $out != *"r-4"* ]]'
check "a restart lists no ops run: the runner does not run it" '[[ $out != *"r-5"* ]]'
check "a restart stops the old session, child too" '[ "$(session_count "$first")" -eq 0 ]'
check "a restart starts one new runner" 'alive "$second" && [ "$second" != "$first" ]'
check "one runner from this pid file" '[ "$(stubs)" -eq 1 ]'
# The stub gives SIGTERM to the process group of its script, and the inner process writes its pid to clean-stop.
rm -f "$tmp/clean-stop"
out=$(m runner); second=$(cat "$tmp/runner.pid")
check "a restart stops the session of the runner with SIGTERM to the inner process, no SIGKILL" \
  '[ -s "$tmp/clean-stop" ] && [[ $out != *SIGKILL* ]]' 'echo "clean-stop: $(cat "$tmp/clean-stop" 2>/dev/null), out: $out"'

# A start that writes its pid file late: a setsid that waits 1.5 s before it runs setsid. The start of the runner, of
# the supervisor and of the handover waits for the pid file up to its timeout, and says so when the file does not come.
mkdir -p "$tmp/slow-setsid"
printf '#!/bin/sh\nsleep 1.5\nexec %s "$@"\n' "$(command -v setsid)" > "$tmp/slow-setsid/setsid"; chmod +x "$tmp/slow-setsid/setsid"
# Waits up to 5 s for a started runner: a pid file with a live pid other than $1, and one stub.
runner_started() {
  local p
  for _ in $(seq 50); do
    p=$(cat "$tmp/runner.pid" 2>/dev/null)
    [ -n "$p" ] && [ "$p" != "$1" ] && alive "$p" && [ "$(stubs)" -eq 1 ] && return 0
    sleep 0.1
  done
  return 1
}
out=$(PATH="$tmp/slow-setsid:$PATH" m runner); runner_started "$second"
slow=$(cat "$tmp/runner.pid")
check "runner waits for the pid file of a slow start, and prints its pid" \
  '[ "$slow" != "$second" ] && alive "$slow" && [[ $out == *"runner: $slow, log in $tmp/runner.log"* ]]' 'echo "pid file: $slow, out: $out"'
out=$(PATH="$tmp/slow-setsid:$PATH" m runner RUNNER_START_TIMEOUT=1); runner_started "$slow"
check "runner says that no pid file came after RUNNER_START_TIMEOUT, and prints not the pid of the old runner" \
  '[[ $out == *"runner: no pid file after 1 s, log in $tmp/runner.log"* ]] && [[ $out != *"runner: $slow,"* ]]' 'echo "out: $out"'
check "the runner of the late pid file starts, and the old one stops" \
  '[ "$(cat "$tmp/runner.pid")" != "$slow" ] && alive "$(cat "$tmp/runner.pid")" && [ "$(session_count "$slow")" -eq 0 ] && [ "$(stubs)" -eq 1 ]'
# start_runner without stop_runner before it: the pid file holds the live pid of a process that is not the runner.
m -f Makefile -f - stop <<<'stop: ; @$(stop_runner)' >/dev/null
sleep 60 & stale=$!
echo "$stale" > "$tmp/runner.pid"
out=$(PATH="$tmp/slow-setsid:$PATH" m RUNNER_START_TIMEOUT=1 -f Makefile -f - start <<<'start: ; @$(start_runner)')
runner_started "$stale"
check "start_runner removes a stale pid file, and prints not its pid when no pid file came after RUNNER_START_TIMEOUT" \
  '[[ $out == *"runner: no pid file after 1 s, log in $tmp/runner.log"* ]] && [[ $out != *"runner: $stale,"* ]]' 'echo "out: $out"'
kill "$stale" 2>/dev/null; wait "$stale" 2>/dev/null
second=$(cat "$tmp/runner.pid")

# The stop without a list (WT-510).
no_list="runner: no list of the running runs: the api did not answer in 1 s or answered with an error"
listless() {
  old=$(cat "$tmp/runner.pid")
  out=$(m runner "$@")
  new=$(cat "$tmp/runner.pid")
}
restarted() { [ "$(session_count "$old")" -eq 0 ] && alive "$new" && [ "$new" != "$old" ] && [ "$(stubs)" -eq 1 ]; }
listless WATCHTOWER_API_URL="http://localhost:$port/slow" LIST_TIMEOUT=1
check "a restart with no answer in LIST_TIMEOUT says why it has no list" '[[ $out == *"$no_list"* && $out != *"stops these running runs"* ]]'
check "a restart with no answer in LIST_TIMEOUT still stops the old runner" 'restarted'
listless WATCHTOWER_API_URL="http://localhost:$port/slow" LIST_TIMEOUT=10
check "a restart with an answer in LIST_TIMEOUT lists the running runs" '[[ $out == *"stops these running runs:"* && $out == *"r-1 WT-1 dev"* && $out != *"no list"* ]]'
listless WATCHTOWER_API_URL="http://localhost:$port/error" LIST_TIMEOUT=1
check "a restart with an error answer says why it has no list" '[[ $out == *"$no_list"* && $out != *"stops these running runs"* ]]'
check "a restart with an error answer still stops the old runner" 'restarted'
listless WATCHTOWER_API_URL="http://localhost:$port/none"
check "a restart with no running run prints no list line" '[[ $out != *"running runs"* ]] && restarted'

m runner >/dev/null; m runner >/dev/null
check "repeated restarts leave one runner" '[ "$(stubs)" -eq 1 ]'

# The team of the runner (ADR 0033). The stub runner prints its WATCHTOWER_TEAM.
team_of() { : > "$tmp/runner.log"; "$@" >/dev/null; logged "^stub runner "; grep "^stub team " "$tmp/runner.log"; }
check "runner gives the runner the team WT when the shell and the command line have none" '[ "$(team_of m runner)" = "stub team WT" ]'
ns_shell() { WATCHTOWER_TEAM=NS m runner; }
check "runner gives the runner the WATCHTOWER_TEAM of the shell" '[ "$(team_of ns_shell)" = "stub team NS" ]'
check "runner gives the runner the WATCHTOWER_TEAM of the command line" '[ "$(team_of m runner WATCHTOWER_TEAM=NS)" = "stub team NS" ]'
check "the team restarts leave one runner" '[ "$(stubs)" -eq 1 ]'

out=$(m status 2>/dev/null)
check "status shows the pid" '[[ $out == *"runner: $(cat "$tmp/runner.pid")"* ]]'

# A runner of the checkout outside the pid file: another shell started it, in a session of its own. A
# stub of a worktree has the marker $tmp/wt, so stubs does not count it.
stray() { STUB_CWD="${1:-$STUB_CWD}" setsid sh test/stub-runner.sh "${2:-$tmp}" </dev/null >/dev/null 2>&1 & disown; }
# The runner processes of the stubs: the children with "cli.ts serve", in STUB_CWD.
serving() { for p in $(pgrep -f "^sh -c .* cli.ts serve$"); do [ "$(readlink "/proc/$p/cwd")" = "$1" ] && echo "$p"; done; }
sessions_of() { for p in $(serving "$1"); do ps -o sid= -p "$p" | tr -d " "; done; }
two_runners() {
  m runner >/dev/null
  stray
  for _ in $(seq 30); do [ "$(serving "$STUB_CWD" | wc -l)" -eq 2 ] && break; sleep 0.1; done
}
stopped_both() { for sid in $old_sids; do [ "$(session_count "$sid")" -eq 0 ] || return 1; done; [ "$(stubs)" -le 1 ]; }

# The stub of the worktree starts 4 s late. The test waits up to 20 s for it and checks that it runs,
# so a slow start fails "the runner of a worktree runs before the stops" first. Without wt_sid, the
# checks that the stops leave it alive then fail too. The limit is a time in microseconds, not a count
# of passes: under load, a pass takes more than 0.1 s.
STUB_DELAY=4 stray "$checkout/.worktrees/wt-1/packages/runner" "$tmp/wt"
wt_end=$((${EPOCHREALTIME/[.,]/} + 20000000))
until [ -n "$(serving "$checkout/.worktrees/wt-1/packages/runner")" ] || [ "${EPOCHREALTIME/[.,]/}" -ge "$wt_end" ]; do
  sleep 0.1
done
wt_sid=$(sessions_of "$checkout/.worktrees/wt-1/packages/runner")
check "the runner of a worktree runs before the stops" '[[ $wt_sid =~ ^[0-9]+$ ]] && [ "$(session_count "$wt_sid")" -gt 0 ]'

two_runners
old_sids=$(sessions_of "$STUB_CWD")
check "two runners of the checkout run, one outside the pid file" '[ "$(echo $old_sids | wc -w)" -eq 2 ] && [ "$(stubs)" -eq 2 ]'
out=$(m status 2>/dev/null)
check "status lists each runner process of the checkout, not the runner of the worktree" '[ "$(grep -c "^runner process: .* cli.ts serve $" <<<"$out")" -eq 2 ] && [ "$(grep -c "^runner process: .* cli.ts serve inner $" <<<"$out")" -eq 2 ] && [[ $out == *"runner: $(cat "$tmp/runner.pid") (pid file)"* ]]'
out=$(m runner)
check "runner stops both runners of the checkout, with their sessions" 'stopped_both && [[ $out == *"runner: stopping"* ]]'
check "runner starts one new runner" '[ "$(stubs)" -eq 1 ] && alive "$(cat "$tmp/runner.pid")"'
check "runner leaves the runner of a worktree alive" '[ -n "$wt_sid" ] && [ "$(session_count "$wt_sid")" -gt 0 ] && [ -n "$(serving "$checkout/.worktrees/wt-1/packages/runner")" ]'

m -f Makefile -f - stop <<<'stop: ; @$(stop_runner)' >/dev/null
two_runners
old_sids=$(sessions_of "$STUB_CWD")
rm -f "$tmp/pack"
m COMPOSE=true up >/dev/null
check "up stops both runners of the checkout, with their sessions, and starts one" 'stopped_both && [ "$(stubs)" -eq 1 ]'
check "up of the primary checkout packs the runner package (WT-794)" '[ "$(cat "$tmp/pack" 2>/dev/null)" = pack ]'
check "up leaves the runner of a worktree alive" '[ -n "$wt_sid" ] && [ "$(session_count "$wt_sid")" -gt 0 ]'

m -f Makefile -f - stop <<<'stop: ; @$(stop_runner)' >/dev/null
two_runners
old_sids=$(sessions_of "$STUB_CWD")
m COMPOSE=true down >/dev/null
check "down stops both runners of the checkout, with their sessions" 'stopped_both && [ "$(stubs)" -eq 0 ]'
check "down leaves the runner of a worktree alive" '[ -n "$wt_sid" ] && [ "$(session_count "$wt_sid")" -gt 0 ]'

# Waits up to 3 s for n runner processes of the checkout.
wait_serving() { for _ in $(seq 30); do [ "$(serving "$STUB_CWD" | wc -l)" -eq "$1" ] && return; sleep 0.1; done; }
stray; wait_serving 1
out=$(m status 2>/dev/null)
check "status with only a runner outside the pid file lists it" '[[ $out != *"not running"* ]] && [ "$(grep -c "^runner process: .* cli.ts serve $" <<<"$out")" -eq 1 ]'
setsid sh test/stub-runner.sh "$tmp" ignore-term </dev/null >/dev/null 2>&1 & disown
wait_serving 2; old_sids=$(sessions_of "$STUB_CWD")
out=$(m -f Makefile -f - stop <<<'stop: ; @$(stop_runner)')
check "a runner outside the pid file that ignores SIGTERM gets SIGKILL" '[[ $out == *SIGKILL* ]] && stopped_both && [ "$(stubs)" -eq 0 ]'
# A runner that started in a terminal: script gives its session a tty. The shell of the terminal is a
# loop that starts the stub. The stop kills the runner, not the session, so the shell stays alive. The
# outer process of the stub has no TERM trap: only a SIGTERM to its process group gets to the inner
# process, which then writes its pid to $tmp/clean-stop.
if command -v script >/dev/null; then
  tty_runner() {
    rm -f "$tmp/clean-stop"
    setsid script -qfc "sh -c 'sh test/stub-runner.sh $tmp & while :; do sleep 0.1; done'" /dev/null </dev/null >/dev/null 2>&1 & disown
    wait_serving 1
    term=$(serving "$STUB_CWD"); term_sid=$(sessions_of "$STUB_CWD")
  }
  clean_stop() { [ -s "$tmp/clean-stop" ] && [[ $out != *SIGKILL* ]]; }
  tty_runner
  out=$(m -f Makefile -f - stop <<<'stop: ; @$(stop_runner)')
  check "the stop of a runner in the session of a terminal stops the runner, not the session" \
    '[[ $out == *"stopping $term, in the session of a terminal"* ]] && ! alive "$term" && [ "$(session_count "$term_sid")" -gt 0 ]'
  check "the stop of a runner in a terminal gets SIGTERM to the inner process, no SIGKILL" 'clean_stop'
  pkill -KILL -s "$term_sid"
  for target in down up runner; do
    tty_runner
    out=$(m COMPOSE=true "$target")
    check "$target stops a runner in a terminal with SIGTERM to the inner process, no SIGKILL" 'clean_stop && ! alive "$term"'
    pkill -KILL -s "$term_sid"
    m -f Makefile -f - stop <<<'stop: ; @$(stop_runner)' >/dev/null
  done
fi
# A runner in a session whose leader exited: the stop sends SIGTERM to the process group of the top
# runner process, so the inner process stops clean.
rm -f "$tmp/clean-stop"
setsid sh -c "sh test/stub-runner.sh $tmp </dev/null >/dev/null 2>&1 & sleep 0.3" </dev/null >/dev/null 2>&1
wait_serving 1; orphan_sid=$(sessions_of "$STUB_CWD")
out=$(m -f Makefile -f - stop <<<'stop: ; @$(stop_runner)')
check "the stop of a runner in a session whose leader exited gets SIGTERM to the inner process, no SIGKILL" \
  '[[ $out == *"in a session whose leader exited"* ]] && [ -s "$tmp/clean-stop" ] && [[ $out != *SIGKILL* ]] && [ -z "$(serving "$STUB_CWD")" ]'
# A session whose leader exited can hold a process that is not of the runner. The runner ignores
# SIGTERM, so the stop sends SIGKILL. The SIGKILL goes to the runner and its children, not to the
# session: the sibling process stays alive.
setsid sh -c "sh test/stub-runner.sh $tmp ignore-term </dev/null >/dev/null 2>&1 & sleep 600 & echo \$! > $tmp/sibling; sleep 0.3" </dev/null >/dev/null 2>&1
wait_serving 1; sibling=$(cat "$tmp/sibling")
out=$(m -f Makefile -f - stop <<<'stop: ; @$(stop_runner)')
for _ in $(seq 10); do [ "$(stubs)" -eq 0 ] && break; sleep 0.1; done
check "the SIGKILL of a runner in a session whose leader exited kills the runner, not the other processes of the session" \
  '[[ $out == *SIGKILL* ]] && [ -z "$(serving "$STUB_CWD")" ] && [ "$(stubs)" -eq 0 ] && alive "$sibling"'
kill -KILL "$sibling" 2>/dev/null
# A runner that a shell without a terminal started in the background: the shell leads the session and
# stays alive. The stop sends SIGTERM to the process group of the top runner process, not to the shell,
# and does not kill the session.
rm -f "$tmp/clean-stop"
setsid sh -c "sh test/stub-runner.sh $tmp </dev/null >/dev/null 2>&1 & while :; do sleep 0.1; done" </dev/null >/dev/null 2>&1 & disown
wait_serving 1; shell_sid=$(sessions_of "$STUB_CWD")
out=$(m -f Makefile -f - stop <<<'stop: ; @$(stop_runner)')
check "the stop of a runner in the session of a live shell stops the runner with SIGTERM, not the shell" \
  '[[ $out == *"in the session of another process"* ]] && [ -s "$tmp/clean-stop" ] && [[ $out != *SIGKILL* ]] && alive "$shell_sid" && [ -z "$(serving "$STUB_CWD")" ]'
pkill -KILL -s "$shell_sid"
[ -z "$wt_sid" ] || pkill -KILL -s "$wt_sid"
# A stub of a worktree that starts late is still in its delay when the test ends. kill_stubs kills it too.
late_stub() { pgrep -f "^sh test/stub-runner.sh $tmp/wt( |$)" | head -1; }
STUB_DELAY=60 stray "$checkout/.worktrees/wt-1/packages/runner" "$tmp/wt"
for _ in $(seq 30); do late=$(late_stub); [ -n "$late" ] && break; sleep 0.1; done
kill_stubs
for _ in $(seq 10); do [ -z "$(late_stub)" ] && break; sleep 0.1; done
check "kill_stubs kills a stub of a worktree in its delay, with its session" \
  '[ -n "$late" ] && [ -z "$(late_stub)" ] && [ "$(session_count "$late")" -eq 0 ]'
m runner >/dev/null

pid=$(cat "$tmp/runner.pid"); pkill -KILL -s "$pid"; sleep 0.2
# The pid of a process that the test started and reaped: no process has it, unless the system gave it
# to a new process since.
sleep 0 & dead=$!; wait "$dead"
echo "$dead" > "$tmp/runner.pid"
out=$(m runner 2>&1); rc=$?
check "a stale pid file is replaced, no error" '[ $rc -eq 0 ] && alive "$(cat "$tmp/runner.pid")" && [[ $out != *stopping* ]]'

# A reused pid (WT-495). The stand-in is a sleep that leads its own session, with a second sleep in it.
# The pid file gets its pid with an older mtime, or STOP_HOOK adds it to the scan with a start time
# that is not its own.
standin() {
  setsid sh -c 'sleep 600 & exec sleep 600' </dev/null >/dev/null 2>&1 &
  disown
  q=$!; echo "$q" >> "$tmp/standins"
  for _ in $(seq 30); do [ "$(session_count "$q")" -eq 2 ] && break; sleep 0.1; done
}
intact() { alive "$q" && [ "$(session_count "$q")" -eq 2 ]; }
# Stops with a hook that runs the shell text $1 after the scan. $q is the pid of the stand-in.
hooked() { printf '%s\n' "$1" > "$tmp/hook"; m STOP_HOOK="$tmp/hook" -f Makefile -f - stop <<<'stop: ; @$(stop_runner)'; }

m -f Makefile -f - stop <<<'stop: ; @$(stop_runner)' >/dev/null
standin; echo "$q" > "$tmp/runner.pid"; touch -d "@$(( $(date +%s) - 60 ))" "$tmp/runner.pid"
out=$(m runner 2>&1); rc=$?
check "a pid file with the pid of a process that started after the write: no signal to it or its session" \
  '[ $rc -eq 0 ] && intact && [[ $out != *stopping* ]] && [ "$(cat "$tmp/runner.pid")" != "$q" ] && alive "$(cat "$tmp/runner.pid")"'
STUB=ignore-term m runner >/dev/null; stubborn=$(cat "$tmp/runner.pid")
logged "^stub runner $stubborn " || { echo "FAIL the stub runner $stubborn is not ready after 3 s"; fails=$((fails + 1)); }
standin
out=$(hooked "sids=\"\$sids $q\"; starts=\"\$starts $q:1\"")
check "a session leader of the scan with a new start time gets no SIGTERM and no pkill -s, the runner gets SIGKILL" \
  '[[ $out == *SIGKILL* ]] && intact && [ "$(session_count "$stubborn")" -eq 0 ]'
STUB=ignore-term m runner >/dev/null; stubborn=$(cat "$tmp/runner.pid")
logged "^stub runner $stubborn " || { echo "FAIL the stub runner $stubborn is not ready after 3 s"; fails=$((fails + 1)); }
out=$(hooked 'kill -KILL "$pid"; for _ in 1 2 3 4 5 6 7 8 9 10; do [ -e "/proc/$pid" ] || break; sleep 0.1; done')
check "pkill -s kills the session of the runner when no process has the pid of its leader" \
  '[[ $out == *SIGKILL* ]] && [ "$(session_count "$stubborn")" -eq 0 ] && [ "$(stubs)" -eq 0 ]'
# A top runner process in the session of a live shell: term gives SIGTERM to its process group.
standin; rm -f "$tmp/clean-stop"
setsid sh -c "sh test/stub-runner.sh $tmp </dev/null >/dev/null 2>&1 & while :; do sleep 0.1; done" </dev/null >/dev/null 2>&1 & disown
wait_serving 1; shell_sid=$(sessions_of "$STUB_CWD")
out=$(hooked "tops=\"\$tops $q\"; procs=\"\$procs $q\"; others=\"\$others $q\"; starts=\"\$starts $q:1\"")
check "a top process of the scan with a new start time gets no SIGTERM to it or its group, and left does not count it" \
  'intact && [ -s "$tmp/clean-stop" ] && [[ $out != *SIGKILL* ]] && [ -z "$(serving "$STUB_CWD")" ]'
pkill -KILL -s "$shell_sid"
# A child of a runner that ignores SIGTERM, in a session whose leader exited: the stop sends SIGKILL to
# each process of its tree.
standin
setsid sh -c "sh test/stub-runner.sh $tmp ignore-term </dev/null >/dev/null 2>&1 & sleep 0.3" </dev/null >/dev/null 2>&1
wait_serving 1
out=$(hooked "procs=\"\$procs $q\"; starts=\"\$starts $q:1\"")
for _ in $(seq 10); do [ "$(stubs)" -eq 0 ] && break; sleep 0.1; done
check "a child of the scan with a new start time gets no SIGKILL, the runner gets it" \
  '[[ $out == *SIGKILL* ]] && intact && [ -z "$(serving "$STUB_CWD")" ] && [ "$(stubs)" -eq 0 ]'
# The hook records a start time that is not the stand-in's, then add records the tree of the stand-in again.
standin
out=$(hooked "starts=\"\$starts $q:1\"; for c in \$(pgrep -P $q); do starts=\"\$starts \$c:1\"; done; add $q")
check "a pid of the scan that add finds again keeps its first start time, and gets no signal" 'intact'
printf 'touch "%s"\n' "$tmp/hook-ran" > "$tmp/hook"
STOP_HOOK="$tmp/hook" m -f Makefile -f - stop <<<'stop: ; @$(stop_runner)' >/dev/null
check "the stop does not source a STOP_HOOK of the environment" '[ ! -e "$tmp/hook-ran" ]'
mkdir -p "$tmp/spaced hook"; printf 'touch "%s"\n' "$tmp/hook-ran" > "$tmp/spaced hook/hook"
m STOP_HOOK="$tmp/spaced hook/hook" -f Makefile -f - stop <<<'stop: ; @$(stop_runner)' >/dev/null
check "the stop sources a STOP_HOOK whose path has a space" '[ -e "$tmp/hook-ran" ]'
m runner >/dev/null

STUB=ignore-term m runner >/dev/null
stubborn=$(cat "$tmp/runner.pid")
# A SIGTERM before the trap of the stub stops the stub.
logged "^stub runner $stubborn " || { echo "FAIL the stub runner $stubborn is not ready after 3 s"; fails=$((fails + 1)); }
out=$(STUB=ignore-term m runner)
check "a runner that ignores SIGTERM gets SIGKILL" '[[ $out == *SIGKILL* ]] && [ "$(session_count "$stubborn")" -eq 0 ]'

m -f Makefile -f - stop <<<'stop: ; @$(stop_runner)' >/dev/null
check "stop removes the pid file and the runner" '[ ! -e "$tmp/runner.pid" ] && [ "$(stubs)" -eq 0 ]'

out=$(m status 2>/dev/null)
check "status without a runner says not running" '[[ $out == *"runner: not running"* ]]'
# A reused pid (WT-521): the stand-in started after the write of the pid file.
standin; echo "$q" > "$tmp/runner.pid"; touch -d "@$(( $(date +%s) - 60 ))" "$tmp/runner.pid"
out=$(m status 2>/dev/null)
check "status with the pid of a process that started after the write of the pid file: no pid file line" \
  '[[ $out != *"runner: $q (pid file)"* && $out == *"runner: not running"* ]] && intact'
pkill -KILL -s "$q"; rm -f "$tmp/runner.pid"

# The fake compose records whether the runner still runs when compose starts.
printf '#!/bin/sh\nif [ -e "%s/runner.pid" ]; then echo "compose with runner"; else echo "compose without runner"; fi >> "%s/calls"\n' "$tmp" "$tmp" > "$tmp/compose"
# The command of make runner: --max-runs only with MAX_RUNS. Without it, max_runs of the settings of the team decides.
out=$(make -s -f Makefile -f - ENV_FILE="$tmp/env" print <<<'print: ; @echo "[$(RUNNER)]"')
check "runner with no MAX_RUNS passes no --max-runs" '[ "$out" = "[pnpm --filter @watchtower/runner start serve]" ]'
out=$(make -s -f Makefile -f - ENV_FILE="$tmp/env" MAX_RUNS=3 print <<<'print: ; @echo "[$(RUNNER)]"')
check "runner MAX_RUNS=3 passes --max-runs 3" '[ "$out" = "[pnpm --filter @watchtower/runner start serve --max-runs 3]" ]'
out=$(MAX_RUNS=3 make -s -f Makefile -f - ENV_FILE="$tmp/env" print <<<'print: ; @echo "[$(RUNNER)]"')
check "runner with MAX_RUNS=3 in the env of make passes --max-runs 3" '[ "$out" = "[pnpm --filter @watchtower/runner start serve --max-runs 3]" ]'
m runner >/dev/null
old=$(cat "$tmp/runner.pid")
: > "$tmp/seed/calls"
m COMPOSE="sh $tmp/compose" up >/dev/null
check "up stops the runner before compose starts" '[ "$(cat "$tmp/calls")" = "compose without runner" ]'
check "up starts one new runner after compose" '! alive "$old" && alive "$(cat "$tmp/runner.pid")" && [ "$(stubs)" -eq 1 ]'
check "up seeds the bundle on the api of the checkout, with no BUNDLE_SEED_FILE: the default export file, else the starter bundle" \
  '[ "$(cat "$tmp/seed/calls")" = "seed api http://localhost:$port root $PWD file " ]'
out=$(m BUNDLE_IMPORT=env bundle-import)
check "bundle-import gives the command bundle wt, no directory, no force, the checkout and the api of the checkout" \
  'grep -qx "BUNDLE=wt" <<<"$out" && grep -qx "BUNDLE_DIR=" <<<"$out" && grep -qx "FORCE=" <<<"$out" && grep -qx "BUNDLE_ROOT=$PWD" <<<"$out" && grep -qx "WATCHTOWER_API_URL=http://localhost:$port" <<<"$out"'
out=$(m BUNDLE_IMPORT=env BUNDLE=light BUNDLE_DIR=other FORCE=1 bundle-import)
check "bundle-import takes BUNDLE, BUNDLE_DIR and FORCE of the command line of make" \
  'grep -qx "BUNDLE=light" <<<"$out" && grep -qx "BUNDLE_DIR=other" <<<"$out" && grep -qx "FORCE=1" <<<"$out"'
m runner >/dev/null
old=$(cat "$tmp/runner.pid")
: > "$tmp/calls"
out=$(m COMPOSE="sh $tmp/compose" SEED=false up 2>&1); rc=$?
check "up fails when the seed fails, and starts no runner" '[ $rc -ne 0 ] && [ "$(cat "$tmp/calls")" = "compose without runner" ] && [ "$(stubs)" -eq 0 ]'
m runner >/dev/null

printf 'COMPOSE_PROJECT_NAME=wt-test\nWATCHTOWER_API_PORT=10100\n' > "$tmp/env"
out=$(COMPOSE_PROJECT_NAME=primary WATCHTOWER_API_PORT=8100 make -n up ENV_FILE="$tmp/env" 2>/dev/null)
check "the project name of .env wins over the shell" '[[ $out == *"-p wt-test up -d --build"* ]]'
check "up renews the anonymous node_modules volumes" '[[ $out == *"up -d --build --renew-anon-volumes watchtower-db watchtower-api watchtower-web watchtower-browser"* ]]'
out=$(env -u WATCHTOWER_API_URL COMPOSE_PROJECT_NAME=primary WATCHTOWER_API_PORT=8100 make -s -f Makefile -f - ENV_FILE="$tmp/env" WORKTREE= print <<<'print: ; @echo $$WATCHTOWER_API_PORT $$WATCHTOWER_API_URL')
check "the port of .env wins over the shell" '[ "$out" = "10100 http://localhost:10100" ]'
out=$(WATCHTOWER_API_URL=http://localhost:8100 make -s -f Makefile -f - ENV_FILE="$tmp/env" WORKTREE= print <<<'print: ; @echo $$WATCHTOWER_API_URL')
check "the primary checkout keeps the API URL of the shell" '[ "$out" = "http://localhost:8100" ]'
printf 'COMPOSE_PROJECT_NAME=wt-test\nWATCHTOWER_API_PORT="10100"\n' > "$tmp/quoted-env"
out=$(env -u WATCHTOWER_API_URL make -s -f Makefile -f - ENV_FILE="$tmp/quoted-env" WORKTREE= print <<<'print: ; @echo $$WATCHTOWER_API_URL')
check "in the primary checkout, a quoted .env port gives the API URL of the port" '[ "$out" = "http://localhost:10100" ]'
printf 'COMPOSE_PROJECT_NAME=wt-test\nWATCHTOWER_API_PORT=10100 # api\n' > "$tmp/comment-env"
out=$(env -u WATCHTOWER_API_URL make -s -f Makefile -f - ENV_FILE="$tmp/comment-env" WORKTREE= print <<<'print: ; @echo $$WATCHTOWER_API_URL')
check "in the primary checkout, a .env port with a comment gives the API URL of the port" '[ "$out" = "http://localhost:10100" ]'

# env_of reads a value as compose does: spaces at the start, export, = or : with spaces around it,
# spaces at the end, quotes and an inline comment.
# env_value <name> <expected> <line>...: the lines are the file, and KEY has the expected value.
env_value() {
  name=$1 want=$2; shift 2
  printf '%s\n' "$@" > "$tmp/env-of"
  got=$(make -s -f Makefile -f - WORKTREE= print <<<'print: ; $(info [$(call env_of,$(ENV_OF),KEY)])@:' ENV_OF="$tmp/env-of")
  check "env_of: $name" '[ "$got" = "[$want]" ]'
}
env_value "KEY=10100 is 10100" 10100 'KEY=10100'
env_value "KEY=\"10100\" is 10100" 10100 'KEY="10100"'
env_value "KEY='10100' is 10100" 10100 "KEY='10100'"
env_value "export KEY=10100 is 10100" 10100 'export KEY=10100'
env_value "KEY = 10100 is 10100" 10100 'KEY = 10100'
env_value "export KEY = \"10100\" is 10100" 10100 'export KEY = "10100"'
env_value "KEY=\"10100 without a closing quote is unchanged" '"10100' 'KEY="10100'
env_value "quotes that do not match are unchanged" "'10100\"" "KEY='10100\""
env_value "OTHERKEY and a comment of KEY do not match" '' 'OTHERKEY=1' '# KEY=1'
env_value "two lines of KEY give the value of the last line" 2 'KEY=1' 'export KEY="2"'
env_value "KEY=\"10100\" and a space is 10100" 10100 'KEY="10100" '
env_value "KEY=\"10100\" and a CR at the end of the line is 10100" 10100 $'KEY="10100"\r'
env_value "KEY=10100 and a space is 10100" 10100 'KEY=10100 '
env_value "KEY=\" 10100 \" and a space keeps the spaces in the quotes" ' 10100 ' 'KEY=" 10100 " '
env_value "  KEY=10100 is 10100" 10100 '  KEY=10100'
env_value "a tab and KEY=10100 is 10100" 10100 $'\tKEY=10100'
env_value "KEY: 10100 is 10100" 10100 'KEY: 10100'
# An inline comment is not part of the value, as with compose. A # with no space before it stays.
env_value "KEY=10100 # api is 10100" 10100 'KEY=10100 # api'
env_value "KEY=\"10100\" # api is 10100" 10100 'KEY="10100" # api'
env_value "KEY='10100' # api is 10100" 10100 "KEY='10100' # api"
env_value "KEY=\"10100\"# api is 10100" 10100 'KEY="10100"# api'
env_value "KEY=a #b # c is a" a 'KEY=a #b # c'
env_value "KEY=\"a # b\" keeps the # in the quotes" 'a # b' 'KEY="a # b"'
env_value "KEY=10100# api keeps the # without a space" '10100# api' 'KEY=10100# api'
env_value "KEY= # c is # c" '# c' 'KEY= # c'
env_value "KEY=10100 # api and a CR is 10100" 10100 $'KEY=10100 # api\r'
env_value "KEY=\"10100\", a CR and # api is 10100" 10100 $'KEY="10100"\r# api'
env_value "KEY=10100 # api, a CR and OTHER=1 is 10100" 10100 $'KEY=10100 # api\rOTHER=1'
# env_value_raw <name> <expected> <text>: the text is the file, with no final newline.
env_value_raw() {
  name=$1 want=$2
  printf '%s' "$3" > "$tmp/env-of"
  got=$(make -s -f Makefile -f - WORKTREE= print <<<'print: ; $(info [$(call env_of,$(ENV_OF),KEY)])@:' ENV_OF="$tmp/env-of")
  check "env_of, no final newline: $name" '[ "$got" = "[$want]" ]'
}
env_value_raw "KEY=1 then KEY= is empty" '' $'KEY=1\nKEY='
env_value_raw "KEY=1 then KEY= and a space is empty" '' $'KEY=1\nKEY= '
env_value_raw "KEY=1 then KEY=2 is 2" 2 $'KEY=1\nKEY=2'
env_value_raw "KEY=1 is 1" 1 'KEY=1'
got=$(make -s -f Makefile -f - WORKTREE= print <<<'print: ; $(info [$(call env_of,$(ENV_OF),KEY)])@:' ENV_OF="$tmp/no-such-env")
check "env_of: a missing file gives an empty value" '[ "$got" = "[]" ]'

# The worktree check: a temp repo and a worktree of it, with the Makefile of this checkout.
git init -q "$tmp/repo" && git -C "$tmp/repo" -c user.name=t -c user.email=t@t commit -q --allow-empty -m init
git -C "$tmp/repo" worktree add -q "$tmp/repo-wt" 2>/dev/null
detect() { make -s -C "$1" -f "$PWD/Makefile" -f - print <<<'print: ; @echo "[$(WORKTREE)]"'; }
check "the primary checkout is not a worktree" '[ "$(detect "$tmp/repo")" = "[]" ]'
check "a git worktree is a worktree" '[ "$(detect "$tmp/repo-wt")" = "[1]" ]'
git -C "$tmp/repo" worktree add -q "$tmp/repo-broken" 2>/dev/null
echo "gitdir: $tmp/moved/.git/worktrees/repo-broken" > "$tmp/repo-broken/.git"
check "a worktree with a broken .git link is a worktree" '[ "$(detect "$tmp/repo-broken")" = "[1]" ]'
# git gives no common dir for a broken .git link. Then the primary port is 8100, not the port of
# the .env of the worktree: the primary .env is not .env.
printf 'WATCHTOWER_API_PORT=%s\n' "$port" > "$tmp/repo-broken/.env"
out=$(make -s -C "$tmp/repo-broken" -f "$PWD/Makefile" -f - print <<<'print: ; @echo "[$(PRIMARY_ENV_FILE)] $(PRIMARY_PORT) [$(PRIMARY_RUNNER_PORT)]"')
check "a worktree with a broken .git link has no primary .env and the primary port 8100" '[ "$out" = "[] 8100 []" ]'
# The primary .env is next to the common git dir: the .env of the temp repo, for its worktree.
out=$(make -s -C "$tmp/repo-wt" -f "$PWD/Makefile" -f - print <<<'print: ; @echo "$(PRIMARY_ENV_FILE)"')
check "the primary .env of a git worktree is the .env of its repo" '[ "$out" = "$(cd "$tmp/repo" && pwd -P)/.env" ]'
# A submodule or a --separate-git-dir clone also has a .git file. It is not a worktree.
git init -q --separate-git-dir "$tmp/sep.git" "$tmp/sep"
check "a checkout with a .git file to a separate git dir is not a worktree" '[ "$(detect "$tmp/sep")" = "[]" ]'

# In a worktree, the URL comes from the port of the worktree .env, never from the shell.
# The .env port is the port of the fake API, and the shell has the URL of a primary api.
# WPORT= gives the worktree a .env without WATCHTOWER_API_PORT, WPORT=<port> a .env with that port.
# The .env of the primary checkout is $tmp/primary-env, with the port 8100 unless PPORT is set.
# PLINE=<line> gives the primary .env that line in place of the port line.
w() {
  if [ -n "${WPORT-$port}" ]; then printf 'WATCHTOWER_API_PORT=%s\n' "${WPORT-$port}" > "$tmp/wt-env"; else : > "$tmp/wt-env"; fi
  printf '%s\n' "${PLINE:-WATCHTOWER_API_PORT=${PPORT:-8100}}" > "$tmp/primary-env"
  WATCHTOWER_API_URL=http://localhost:8100 make --no-print-directory DATA="$tmp" RUNNER_CWD="$checkout/packages/runner" ENV_FILE="$tmp/wt-env" \
    PRIMARY_ENV_FILE="${PRIMARY_ENV:-$tmp/primary-env}" \
    WORKTREE=1 DOCKER="sh test/stub-docker.sh $tmp/docker" COMPOSE="sh $tmp/compose" RUNNER="sh test/stub-runner.sh $tmp" \
    SUPERVISOR="sh test/stub-supervisor.sh $tmp" SEED="sh test/stub-seed.sh $tmp/seed" DRAIN_RUNNER="sh test/stub-drain.sh $tmp" \
    RUNNER_PACKAGE=true STOP_TIMEOUT=1 SUPERVISOR_STOP_TIMEOUT=1 "$@"
}
out=$(WATCHTOWER_API_URL=http://localhost:8100 make -s -f Makefile -f - ENV_FILE="$tmp/env" WORKTREE=1 print <<<'print: ; @echo $$WATCHTOWER_API_URL')
check "in a worktree, the URL of the worktree wins over the shell" '[ "$out" = "http://localhost:10100" ]'
out=$(WATCHTOWER_API_URL=http://localhost:8100 make -s -f Makefile -f - ENV_FILE="$tmp/env" WORKTREE=yes print <<<'print: ; @echo "$$WATCHTOWER_API_URL [$(UP_RUNNER)]"')
check "any value of WORKTREE that is not empty gives a worktree" '[ "$out" = "http://localhost:10100 []" ]'

m runner >/dev/null
old=$(cat "$tmp/runner.pid")
out=$(w up)
check "up in a worktree stops the runner" '! alive "$old" && [ ! -e "$tmp/runner.pid" ]'
check "up in a worktree runs compose and starts no runner" '[ "$(tail -n 1 "$tmp/calls")" = "compose without runner" ] && [ "$(stubs)" -eq 0 ]'
check "up in a worktree says no runner started and names the flag" '[[ $out == *"runner: not started"* && $out == *WORKTREE_RUNNER=1* ]]'

: > "$tmp/runner.log"
out=$(w up WORKTREE_RUNNER=1)
logged "^stub runner "
check "up WORKTREE_RUNNER=1 in a worktree starts a runner" 'alive "$(cat "$tmp/runner.pid")" && [ "$(stubs)" -eq 1 ]'
check "the runner of a worktree uses the api of the worktree" 'grep -q "api http://localhost:$port$" "$tmp/runner.log"'
check "the runner gets no state of make in its env" '! grep "^stub env " "$tmp/runner.log"'

old=$(cat "$tmp/runner.pid")
out=$(w down)
check "down in a worktree stops the runner" '! alive "$old" && [ ! -e "$tmp/runner.pid" ] && [[ $out == *"runner: stopping $old"* ]]'

: > "$tmp/runner.log"
w runner >/dev/null
logged "^stub runner "
check "runner in a worktree starts a runner" 'alive "$(cat "$tmp/runner.pid")"'
check "runner in a worktree uses the api of the worktree" 'grep -q "api http://localhost:$port$" "$tmp/runner.log"'

# A worktree .env without WATCHTOWER_API_PORT gives the port 8100 of the primary api: no runner starts.
# The runner target stops the old runner before the start, and the shells of a stub that stops cleanly write
# "Terminated" to the runner log. So the old runner stops before the log is emptied: the log then shows only the start.
w -f Makefile -f - stop <<<'stop: ; @$(stop_runner)' >/dev/null
: > "$tmp/runner.log"
out=$(WPORT= w runner 2>&1); rc=$?
check "runner in a worktree without a port fails and says why" '[ $rc -ne 0 ] && [[ $out == *"has no WATCHTOWER_API_PORT"* ]]'
check "runner in a worktree without a port starts no runner" '[ ! -e "$tmp/runner.pid" ] && [ "$(stubs)" -eq 0 ] && [ ! -s "$tmp/runner.log" ]' 'echo "pid file: $(cat "$tmp/runner.pid" 2>/dev/null), stubs: $(stubs), log: $(cat "$tmp/runner.log")"'
: > "$tmp/calls"
out=$(WPORT= w up WORKTREE_RUNNER=1 2>&1); rc=$?
check "up WORKTREE_RUNNER=1 in a worktree without a port runs compose, starts no runner" '[ $rc -ne 0 ] && [ "$(cat "$tmp/calls")" = "compose without runner" ] && [ ! -e "$tmp/runner.pid" ] && [ "$(stubs)" -eq 0 ] && [[ $out == *"has no WATCHTOWER_API_PORT"* ]]'

# A worktree runner never uses the port of the primary api: the port of the primary .env, else 8100.
# refused <name> <message>: the last make failed with the message and started no runner.
# When the check fails, it stops the runner that the make started. Then the next check starts clean,
# and one failure does not make each later check fail.
refused() {
  msg=$2 before=$fails
  check "$1" '[ $rc -ne 0 ] && [[ $out == *"$msg"* ]] && [ ! -e "$tmp/runner.pid" ] && [ "$(stubs)" -eq 0 ] && [ ! -s "$tmp/runner.log" ]'
  [ $fails -eq $before ] && return
  pid=$(cat "$tmp/runner.pid" 2>/dev/null) && pkill -KILL -s "$pid" 2>/dev/null
  kill_stubs
  for _ in $(seq 30); do [ "$(stubs)" -eq 0 ] && break; sleep 0.1; done
  rm -f "$tmp/runner.pid"; : > "$tmp/runner.log"
}
primary="port 8100 is the port of the primary api"
: > "$tmp/runner.log"
out=$(WPORT=8100 w runner 2>&1); rc=$?
refused "runner in a worktree with the port of the primary api fails, names the port and starts no runner" "$primary"
out=$(PPORT=$port w runner 2>&1); rc=$?
refused "runner in a worktree with the port of the primary .env fails, names the port and starts no runner" "port $port is the port of the primary api"
# The primary .env can quote the port or export it, as compose allows.
out=$(PLINE="WATCHTOWER_API_PORT=\"$port\"" w runner 2>&1); rc=$?
refused "runner in a worktree with a quoted port in the primary .env fails, names the port and starts no runner" "port $port is the port of the primary api"
out=$(PLINE="export WATCHTOWER_API_PORT=$port" w runner 2>&1); rc=$?
refused "runner in a worktree with an export port in the primary .env fails, names the port and starts no runner" "port $port is the port of the primary api"
out=$(PLINE="WATCHTOWER_API_PORT=\"$port\" " w runner 2>&1); rc=$?
refused "runner in a worktree with a quoted port and a space in the primary .env fails, names the port and starts no runner" "port $port is the port of the primary api"
out=$(PLINE="  WATCHTOWER_API_PORT=$port" w runner 2>&1); rc=$?
refused "runner in a worktree with spaces before the port in the primary .env fails, names the port and starts no runner" "port $port is the port of the primary api"
out=$(PLINE="WATCHTOWER_API_PORT=\"$port\" # api" w runner 2>&1); rc=$?
refused "runner in a worktree with a quoted port and a comment in the primary .env fails, names the port and starts no runner" "port $port is the port of the primary api"
out=$(PLINE="WATCHTOWER_API_PORT=$port # api" w runner 2>&1); rc=$?
refused "runner in a worktree with a port and a comment in the primary .env fails, names the port and starts no runner" "port $port is the port of the primary api"
out=$(w runner WATCHTOWER_API_PORT=8100 2>&1); rc=$?
refused "runner in a worktree with the primary port on the command line fails and starts no runner" "$primary"
# A URL with userinfo or an IPv6 host on the command line: the port is after the last : of the host.
out=$(w runner WATCHTOWER_API_URL=http://u:p@localhost:8100 2>&1); rc=$?
refused "runner in a worktree with the primary port in a URL with userinfo fails and starts no runner" "$primary"
out=$(w runner 'WATCHTOWER_API_URL=http://[::1]:8100' 2>&1); rc=$?
refused "runner in a worktree with the primary port in an IPv6 URL fails and starts no runner" "$primary"
out=$(w runner WATCHTOWER_API_PORT= 2>&1); rc=$?
refused "runner in a worktree with an empty port on the command line fails and says why" "has no WATCHTOWER_API_PORT"
# A port with leading zeros is the same port: http://localhost:08100 connects to 8100.
out=$(WPORT=08100 w runner 2>&1); rc=$?
refused "runner in a worktree with the primary port and leading zeros fails and starts no runner" "$primary"
out=$(WPORT=8200 PPORT=08200 w runner 2>&1); rc=$?
refused "runner in a worktree with the port of a primary .env with leading zeros fails" "port 8200 is the port of the primary api"
out=$(PRIMARY_ENV="$tmp/no-such-env" WPORT=8100 w runner 2>&1); rc=$?
refused "runner in a worktree with port 8100 and no primary .env fails and starts no runner" "$primary"
out=$(WPORT=8100 w runner PRIMARY_ENV_FILE= 2>&1); rc=$?
refused "runner in a worktree with port 8100 and no primary .env file name fails and says the default port" "(no primary .env: the default port 8100)"
printf 'WATCHTOWER_API_PORT=%%\n' > "$tmp/pct-env"
printf 'WATCHTOWER_API_PORT=%s\n' "$port" > "$tmp/pct-wt-env"
out=$(make -s -f Makefile -f - WORKTREE=1 ENV_FILE="$tmp/pct-wt-env" PRIMARY_ENV_FILE="$tmp/pct-env" print <<<'print: ; @echo "$(PRIMARY_PORT) [$(PRIMARY_RUNNER_PORT)]"')
check "a primary .env port that is not all digits gives the primary port 8100" '[ "$out" = "8100 []" ]'
: > "$tmp/calls"
out=$(WPORT=8100 w up WORKTREE_RUNNER=1 2>&1); rc=$?
refused "up WORKTREE_RUNNER=1 in a worktree with the port of the primary api starts no runner" "$primary"
check "up WORKTREE_RUNNER=1 in a worktree with the port of the primary api runs compose" '[ "$(cat "$tmp/calls")" = "compose without runner" ]'
out=$(PPORT=$((port + 1)) w runner 2>&1); rc=$?
logged "^stub runner "
check "runner in a worktree with a port that is not the primary port starts a runner" '[ $rc -eq 0 ] && alive "$(cat "$tmp/runner.pid")" && grep -q "api http://localhost:$port$" "$tmp/runner.log"'
m -f Makefile -f - stop <<<'stop: ; @$(stop_runner)' >/dev/null

# A run of the runner has WATCHTOWER_RUN in its env. A chat runs in the primary checkout of the
# runner, which is not a worktree: with the marker, no runner starts there.
m -f Makefile -f - stop <<<'stop: ; @$(stop_runner)' >/dev/null
: > "$tmp/calls"; : > "$tmp/runner.log"
out=$(WATCHTOWER_RUN=1 m COMPOSE="sh $tmp/compose" up 2>&1); rc=$?
check "up with the run marker runs compose and starts no runner" '[ $rc -eq 0 ] && [ "$(cat "$tmp/calls")" = "compose without runner" ] && [ ! -e "$tmp/runner.pid" ] && [ "$(stubs)" -eq 0 ]'
check "up with the run marker says why no runner started" '[[ $out == *"runner: not started, WATCHTOWER_RUN is set"* ]]'
out=$(WATCHTOWER_RUN=1 m COMPOSE="sh $tmp/compose" up WORKTREE_RUNNER=1 2>&1); rc=$?
check "up WORKTREE_RUNNER=1 with the run marker starts no runner and says why" '[ $rc -eq 0 ] && [ ! -e "$tmp/runner.pid" ] && [ "$(stubs)" -eq 0 ] && [[ $out == *"runner: not started, WATCHTOWER_RUN is set"* ]]'
out=$(WATCHTOWER_RUN=1 w up WORKTREE_RUNNER=1 2>&1); rc=$?
check "up WORKTREE_RUNNER=1 with the run marker in a worktree with a port starts no runner" '[ $rc -eq 0 ] && [ ! -e "$tmp/runner.pid" ] && [ "$(stubs)" -eq 0 ] && [[ $out == *"runner: not started, WATCHTOWER_RUN is set"* ]]'
out=$(WATCHTOWER_RUN=1 m runner 2>&1); rc=$?
check "runner with the run marker fails, says why and writes no pid file" '[ $rc -ne 0 ] && [[ $out == *"WATCHTOWER_RUN is set"* ]] && [ ! -e "$tmp/runner.pid" ] && [ "$(stubs)" -eq 0 ] && [ ! -s "$tmp/runner.log" ]'
m runner >/dev/null
old=$(cat "$tmp/runner.pid")
: > "$tmp/drain-calls"
out=$(WATCHTOWER_RUN=1 m runner 2>&1); rc=$?
check "runner with the run marker does not drain or stop the runner of the checkout" '[ $rc -ne 0 ] && [ ! -s "$tmp/drain-calls" ] && alive "$old" && [ "$(cat "$tmp/runner.pid")" = "$old" ]'
out=$(WATCHTOWER_RUN=1 m COMPOSE="sh $tmp/compose" up 2>&1); rc=$?
check "up with the run marker does not stop the runner of the checkout, runs compose and says why" '[ $rc -eq 0 ] && alive "$old" && [ "$(cat "$tmp/runner.pid")" = "$old" ] && [ "$(stubs)" -eq 1 ] && [ "$(tail -n 1 "$tmp/calls")" = "compose with runner" ] && [[ $out == *"runner: not stopped, WATCHTOWER_RUN is set: a run of the runner made this call."* ]] && [[ $out != *"runner: stopping"* ]]'
: > "$tmp/calls"
out=$(WATCHTOWER_RUN=1 m COMPOSE="sh $tmp/compose" down 2>&1); rc=$?
check "down with the run marker does not stop the runner of the checkout, runs compose and says why" '[ $rc -eq 0 ] && alive "$old" && [ "$(cat "$tmp/runner.pid")" = "$old" ] && [ "$(stubs)" -eq 1 ] && [ "$(cat "$tmp/calls")" = "compose with runner" ] && [[ $out == *"runner: not stopped, WATCHTOWER_RUN is set: a run of the runner made this call."* ]] && [[ $out != *"runner: stopping"* ]]'
m -f Makefile -f - stop <<<'stop: ; @$(stop_runner)' >/dev/null
: > "$tmp/calls"
out=$(WATCHTOWER_RUN=1 m COMPOSE="sh $tmp/compose" down 2>&1); rc=$?
check "down with the run marker and no runner runs compose" '[ $rc -eq 0 ] && [ "$(cat "$tmp/calls")" = "compose without runner" ] && [ "$(stubs)" -eq 0 ]'

# watchtower-db: up makes its data dir before compose up, and compose gets the uid and gid of the
# user of make. The fake compose records both.
m -f Makefile -f - stop <<<'stop: ; @$(stop_runner)' >/dev/null
printf '#!/bin/sh\nif [ -d "%s/pg" ]; then echo "pg dir"; else echo "no pg dir"; fi > "%s/db-calls"\necho "user $WATCHTOWER_UID:$WATCHTOWER_GID" >> "%s/db-calls"\n' "$tmp" "$tmp" "$tmp" > "$tmp/db-compose"
rm -rf "$tmp/pg"
m COMPOSE="sh $tmp/db-compose" up WORKTREE=1 >/dev/null 2>&1
check "up makes the pg data dir before compose up" '[ "$(head -n 1 "$tmp/db-calls")" = "pg dir" ]'
check "compose gets the uid and gid of the user of make" '[ "$(tail -n 1 "$tmp/db-calls")" = "user $(id -u):$(id -g)" ]'
echo keep > "$tmp/pg/PG_VERSION"
m COMPOSE="sh $tmp/db-compose" up WORKTREE=1 >/dev/null 2>&1
check "up again keeps the files of the pg data dir" '[ "$(cat "$tmp/pg/PG_VERSION")" = keep ]'
out=$(make -n status ENV_FILE="$tmp/env" 2>/dev/null)
check "status lists watchtower-db" '[[ $out == *"-p wt-test ps watchtower-db watchtower-api watchtower-web watchtower-browser"* ]]'
check "compose.yaml gives watchtower-db no published port" '! sed -n "/^  watchtower-db:/,/^  [a-z]/p" compose.yaml | grep -q "ports:"'
check "compose.yaml mounts .data/pg on the data path of Postgres 18" 'sed -n "/^  watchtower-db:/,/^  [a-z]/p" compose.yaml | grep -q "image: postgres:18\.[0-9]*-alpine" && grep -q -- "- ./.data/pg:/var/lib/postgresql$" compose.yaml'
check "compose.yaml runs watchtower-db as WATCHTOWER_UID:WATCHTOWER_GID" 'sed -n "/^  watchtower-db:/,/^  [a-z]/p" compose.yaml | grep -qF "user: \"\${WATCHTOWER_UID:-1000}:\${WATCHTOWER_GID:-1000}\""'
check "compose.yaml runs watchtower-api and watchtower-web as WATCHTOWER_UID:WATCHTOWER_GID" '(for s in api web; do sed -n "/^  watchtower-$s:/,/^  [a-z]/p" compose.yaml | grep -qF "user: \"\${WATCHTOWER_UID:-1000}:\${WATCHTOWER_GID:-1000}\"" || exit 1; done)'
check "compose.yaml runs each service that mounts the checkout with a user" 'awk "/^  [a-z]/{s=\$1} /^    user:/{u[s]=1} /- \\.:\\/app\$/{m[s]=1} END{for(x in m) if(!u[x]) exit 1}" compose.yaml'
check "compose.yaml builds the image with the uid and the gid of the checkout" 'grep -qF "WATCHTOWER_UID: \${WATCHTOWER_UID:-1000}" compose.yaml && grep -qF "WATCHTOWER_GID: \${WATCHTOWER_GID:-1000}" compose.yaml'
check "the healthcheck of watchtower-db waits for TCP, not only the unix socket" 'sed -n "/^  watchtower-db:/,/^  [a-z]/p" compose.yaml | grep -qF "\"pg_isready\", \"-h\", \"127.0.0.1\""'

# The network prune of up and the compose down of down, with the stub docker. d runs as a worktree
# with the project wt-test, and no runner starts.
m -f Makefile -f - stop <<<'stop: ; @$(stop_runner)' >/dev/null
d() { m ENV_FILE="$tmp/env" WORKTREE=1 "$@"; }
ds="$tmp/docker"
reset() {
  : > "$ds/calls"
  rm -f "$ds/rm-fails" "$ds/inspect-fails" "$ds/ps-stale" "$ds/container-fails" "$ds"/ps/* "$ds"/created/* "$ds"/containers/*
  printf '%s\n' "$@" > "$ds/networks"
}
reset watchtower-wt-1_default watchtower-wt-2_default watchtower-wt-3_default other_default bridge
echo c-stopped > "$ds/ps/watchtower-wt-2_default"
echo c-running > "$ds/ps/watchtower-wt-3_default"
out=$(d up 2>&1); rc=$?
check "up removes a watchtower network with no container and prints its name" '[ $rc -eq 0 ] && ! grep -qx watchtower-wt-1_default "$ds/networks" && [[ $out == *"networks: removed watchtower-wt-1_default"* ]]'
check "up keeps a watchtower network with a stopped container" 'grep -qx watchtower-wt-2_default "$ds/networks" && [[ $out != *"removed watchtower-wt-2_default"* ]]'
check "up keeps a watchtower network with a running container" 'grep -qx watchtower-wt-3_default "$ds/networks" && [[ $out != *"removed watchtower-wt-3_default"* ]]'
check "up does not touch a network that does not start with watchtower" 'grep -qx other_default "$ds/networks" && grep -qx bridge "$ds/networks" && ! grep -E "(other_default|bridge)" "$ds/calls"'
check "up checks stopped containers too" 'grep -qx "docker ps -aq --filter network=watchtower-wt-2_default" "$ds/calls"'
check "up checks the age of a network with no container" 'grep -qx "docker network inspect -f {{.Created.Unix}} watchtower-wt-1_default" "$ds/calls"'
check "up prunes before compose up" '[ "$(grep -n "network rm" "$ds/calls" | cut -d: -f1)" -lt "$(grep -n "compose -p wt-test up -d" "$ds/calls" | cut -d: -f1)" ]'

reset watchtower-wt-1_default watchtower-wt-4_default
echo watchtower-wt-1_default > "$ds/rm-fails"
out=$(d up 2>&1); rc=$?
check "up warns when a network removal fails and goes on" '[ $rc -eq 0 ] && [[ $out == *"warning, could not remove watchtower-wt-1_default"* ]] && [[ $out == *"networks: removed watchtower-wt-4_default"* ]] && grep -q "compose -p wt-test up -d" "$ds/calls"'

reset watchtower-wt-5_default watchtower-wt-6_default
date +%s > "$ds/created/watchtower-wt-5_default"
echo $(( $(date +%s) - 300 )) > "$ds/created/watchtower-wt-6_default"
out=$(d up 2>&1); rc=$?
check "up keeps a watchtower network with no container that is younger than 5 minutes" '[ $rc -eq 0 ] && grep -qx watchtower-wt-5_default "$ds/networks" && [[ $out != *"removed watchtower-wt-5_default"* ]]'
check "up removes a watchtower network with no container that is 5 minutes old" '! grep -qx watchtower-wt-6_default "$ds/networks" && [[ $out == *"networks: removed watchtower-wt-6_default"* ]]'

reset watchtower-wt-7_default watchtower-wt-8_default watchtower-wt-9_default
echo watchtower-wt-7_default > "$ds/inspect-fails"
echo x > "$ds/created/watchtower-wt-8_default"
out=$(d up 2>&1); rc=$?
check "up keeps a watchtower network when the age check fails and goes on" '[ $rc -eq 0 ] && grep -qx watchtower-wt-7_default "$ds/networks" && [[ $out == *"kept watchtower-wt-7_default, the age check failed"* ]] && [[ $out == *"networks: removed watchtower-wt-9_default"* ]]'
check "up keeps a watchtower network with an age that is not a number and runs compose up" 'grep -qx watchtower-wt-8_default "$ds/networks" && [[ $out == *"kept watchtower-wt-8_default, the age check failed"* ]] && grep -q "compose -p wt-test up -d" "$ds/calls"'

reset; rm -f "$ds/networks"
out=$(d up 2>&1); rc=$?
check "up without docker warns in the prune, then compose up fails" '[ $rc -ne 0 ] && [[ $out == *"networks: not pruned, docker is not reachable"* ]] && grep -q "compose -p wt-test up -d" "$ds/calls"'

m runner >/dev/null
old=$(cat "$tmp/runner.pid")
reset watchtower-wt-test_default
out=$(d down 2>&1); rc=$?
check "down stops the runner, then runs compose down -v for the project" '[ $rc -eq 0 ] && ! alive "$old" && [ "$(cat "$ds/calls")" = "docker compose -p wt-test down -v" ]'
check "down does not stop the services only" '[[ $out != *" stop "* ]]'
check "down leaves the data dir" '[ -d "$tmp" ] && [ -e "$tmp/runner.log" ]'
reset
out=$(d down 2>&1); rc=$?
check "down on a stack that is not up exits 0" '[ $rc -eq 0 ]'

# host-check: the fake API answers, a closed port does not. A slow host must not hold the check.
closed=$((port + 1))
# hc runs with no URL in the shell unless the call gives one in its env.
hc() { env -u WHISPER_URL -u LLM_URL ${SHELL_URL:+WHISPER_URL="$SHELL_URL"} \
  make --no-print-directory HOST_ENV_FILE="$tmp/host.env" HOST_TIMEOUT=1 "$@" host-check 2>&1; }
printf 'WHISPER_URL=http://localhost:%s\nLLM_URL=\n' "$port" > "$tmp/host.env"
out=$(hc); rc=$?
check "host-check says reachable for a service that answers" '[ $rc -eq 0 ] && [[ $out == *"WHISPER_URL: reachable, http://localhost:$port"* ]]'
check "host-check says not set for an empty URL" '[[ $out == *"LLM_URL: not set"* ]]'
out=$(hc LLM_URL="http://localhost:$closed"); rc=$?
check "host-check says unreachable and exits 0" '[ $rc -eq 0 ] && [[ $out == *"LLM_URL: unreachable, http://localhost:$closed"* ]]'
out=$(SHELL_URL="http://localhost:$closed" hc)
check "the URL of the shell wins over the file" '[[ $out == *"WHISPER_URL: unreachable, http://localhost:$closed"* ]]'
printf 'WHISPER_URL=http://localhost:%s\nWHISPER_URL=http://localhost:%s\n' "$closed" "$port" > "$tmp/host.env"
out=$(hc)
check "the last line of a key in the file wins" '[[ $out == *"WHISPER_URL: reachable, http://localhost:$port"* ]]'
rm -f "$tmp/host.env"
out=$(hc); rc=$?
check "host-check without the file says not set for each URL" '[ $rc -eq 0 ] && [[ $out == *"WHISPER_URL: not set"* && $out == *"LLM_URL: not set"* ]]'
out=$(hc WHISPER_URL='http://x"; echo injected; "')
check "a quote in a URL does no harm" '! grep -qx injected <<<"$out" && [[ $out == *"WHISPER_URL: unreachable"* ]]'
start=$(date +%s)
hc WHISPER_URL=http://10.255.255.1 >/dev/null
check "host-check stops at the timeout" '[ $(( $(date +%s) - start )) -le 3 ]'

# make prune calls packages/runner/bin/prune with PRUNE_AGE and DOCKER: the checks of the prune itself are in
# packages/runner/test/prune.sh. These check that make prune gives the same output and exit code.
ago() { date -u -d "@$(( $(date +%s) - $1 ))" +%Y-%m-%dT%H:%M:%S.123456789Z; }
ctr() { echo "$2 $3 $4 /$1" > "$ds/containers/id-$1"; }
has() { [ -e "$ds/containers/id-$1" ]; }
reset other_default
ctr exited-old exited "$(ago $((5 * 86400)))" "$(ago $((4 * 86400)))"
ctr pin exited "$(ago $((5 * 86400)))" "$(ago 600)"
out=$(d prune 2>&1); rc=$?
check "make prune runs the steps of bin/prune with the default PRUNE_AGE of 72h" '[ $rc -eq 0 ] && ! has exited-old && has pin && [[ $out == *"prune: removed exited-old"* ]] && [[ $out == *"prune: containers removed: 1"* ]] && grep -qx "docker builder prune -f --filter until=72h" "$ds/calls"'
reset other_default
ctr young exited "$(ago $((5 * 86400)))" "$(ago 1770)"
ctr old exited "$(ago $((5 * 86400)))" "$(ago 1830)"
out=$(d prune PRUNE_AGE=30m 2>&1); rc=$?
check "make prune PRUNE_AGE=30m gives the age to bin/prune" '[ $rc -eq 0 ] && has young && ! has old && grep -qx "docker builder prune -f --filter until=30m" "$ds/calls"'
reset other_default
out=$(d prune PRUNE_AGE="72h x" 2>&1); rc=$?
check "make prune with a bad PRUNE_AGE fails as bin/prune does" '[ $rc -ne 0 ] && [[ $out == *"prune: PRUNE_AGE must be a whole number of h, m or s"* ]] && [ ! -s "$ds/calls" ]'
reset other_default; echo volume > "$ds/prune-fails"
out=$(d prune 2>&1); rc=$?
check "make prune exits non-zero when a step of bin/prune fails" '[ $rc -ne 0 ] && [[ $out == *"prune: warning, the volume prune failed"* ]]'
rm -f "$ds/prune-fails"
reset other_default
out=$(WATCHTOWER_RUN=1 d prune 2>&1); rc=$?
check "make prune with the run marker fails, says why and makes no docker call" '[ $rc -ne 0 ] && [[ $out == *"prune: not run, WATCHTOWER_RUN is set"* ]] && [ ! -s "$ds/calls" ]'
out=$(d prune WATCHTOWER_RUN=1 2>&1); rc=$?
check "make prune WATCHTOWER_RUN=1 on the command line fails too" '[ $rc -ne 0 ] && [[ $out == *"prune: not run, WATCHTOWER_RUN is set"* ]] && [ ! -s "$ds/calls" ]'

# The supervisor (ADR 0017): make up, make down and make runner do not stop it. make up starts it when it does not run.
sups() { pgrep -f "^sh test/stub-supervisor.sh $tmp( |$)" | wc -l; }
# The state of the supervisor that a check reads: the pid file, its process, the stubs, and the processes left in the
# session $1.
sup_state() {
  local p; p=$(cat "$tmp/supervisor.pid" 2>/dev/null)
  echo "pid file: ${p:-empty}, $(alive "$p" && echo alive || echo not alive), stubs: $(sups)${1:+, processes in the session $1: $(session_count "$1")}"
}
# Waits up to 5 s for a started supervisor: a pid file with a live pid, one stub, and no process left in the session $1.
# make supervisor and make up return before this state: the start writes the pid file before the loop starts the stub,
# and can end before the pid file is there. The stub forks a subshell with its command line before the exec of its
# child. So for some ms the pid file can be empty, and the count of stubs 0 or 2. A SIGKILL to the old session also
# takes some ms.
sup_started() {
  local p
  for _ in $(seq 50); do
    p=$(cat "$tmp/supervisor.pid" 2>/dev/null)
    [ -n "$p" ] && alive "$p" && [ "$(sups)" -eq 1 ] && { [ -z "${1:-}" ] || [ "$(session_count "$1")" -eq 0 ]; } && return 0
    sleep 0.1
  done
  return 1
}
m supervisor >/dev/null
out=$(m supervisor); sup_started
sup=$(cat "$tmp/supervisor.pid")
check "supervisor starts, writes its pid and leads a new session" 'alive "$sup" && [[ $out == *"supervisor: $sup, log in $tmp/supervisor.log"* ]] && [ "$(ps -o sid= -p "$sup" | tr -d " ")" = "$sup" ] && [ "$(sups)" -eq 1 ]' sup_state
check "the supervisor gets no state of make in its env" '! grep "^stub env " "$tmp/supervisor.log"'
# A start that writes its pid file late: the slow setsid of the runner checks.
out=$(PATH="$tmp/slow-setsid:$PATH" m supervisor); sup_started
slow=$(cat "$tmp/supervisor.pid")
check "supervisor waits for the pid file of a slow start, and prints its pid" '[ -n "$slow" ] && [[ $out == *"supervisor: $slow, log in $tmp/supervisor.log"* ]]' sup_state
out=$(PATH="$tmp/slow-setsid:$PATH" m supervisor SUPERVISOR_START_TIMEOUT=1); sup_started "$slow"
check "supervisor says that no pid file came after SUPERVISOR_START_TIMEOUT" '[[ $out == *"supervisor: no pid file after 1 s, log in $tmp/supervisor.log"* ]]' sup_state
# The team of the supervisor (ADR 0033): as for the runner, the supervisor itself has no default.
sup_team() { : > "$tmp/supervisor.log"; "$@" >/dev/null; for _ in $(seq 30); do grep -q "^stub team " "$tmp/supervisor.log" && break; sleep 0.1; done; grep "^stub team " "$tmp/supervisor.log"; }
check "supervisor gives the supervisor the team WT when the shell and the command line have none" '[ "$(sup_team m supervisor)" = "stub team WT" ]'
ns_sup() { WATCHTOWER_TEAM=NS m supervisor; }
check "supervisor gives the supervisor the WATCHTOWER_TEAM of the shell" '[ "$(sup_team ns_sup)" = "stub team NS" ]'
check "supervisor gives the supervisor the WATCHTOWER_TEAM of the command line" '[ "$(sup_team m supervisor WATCHTOWER_TEAM=NS)" = "stub team NS" ]'
m supervisor >/dev/null; sup_started
sup=$(cat "$tmp/supervisor.pid")
out=$(m COMPOSE=true up)
check "up leaves the supervisor alive, and starts no second one" 'alive "$sup" && [ "$(cat "$tmp/supervisor.pid")" = "$sup" ] && [ "$(sups)" -eq 1 ] && [[ $out == *"supervisor: $sup runs, not restarted"* ]]' sup_state
m COMPOSE=true down >/dev/null
check "down leaves the supervisor alive" 'alive "$sup" && [ "$(sups)" -eq 1 ]' sup_state
m runner >/dev/null
check "runner leaves the supervisor alive" 'alive "$sup" && [ "$(sups)" -eq 1 ] && alive "$(cat "$tmp/runner.pid")"' sup_state
out=$(m status 2>/dev/null)
check "status shows the supervisor and its process" '[[ $out == *"supervisor: $sup (pid file)"* ]] && [ "$(grep -c "^supervisor process: .* cli.ts supervise $" <<<"$out")" -eq 1 ]'
rm -f "$tmp/supervisor-stop"
out=$(m supervisor); sup_started "$sup"
new=$(cat "$tmp/supervisor.pid")
check "supervisor restarts it: a clean stop of the old session, and one new supervisor" '[ "$(session_count "$sup")" -eq 0 ] && [ -s "$tmp/supervisor-stop" ] && [[ $out != *SIGKILL* ]] && alive "$new" && [ "$new" != "$sup" ] && [ "$(sups)" -eq 1 ] && [[ $out == *"supervisor: stopping $sup"* ]]' 'sup_state "$sup"'
check "supervisor says how long the stop waits for an ops command" '[[ $out == *"supervisor: waits up to 1 s for an ops command in progress"* ]]'
# A clean stop has no SIGKILL. sup_started waits until the SIGKILL ends the session, and the child can write
# supervisor-stop before the SIGKILL. So a check of a clean stop also reads the SIGKILL line of make supervisor.
m supervisor SUPERVISOR="sh test/stub-supervisor.sh $tmp linger" >/dev/null; sup_started
linger=$(cat "$tmp/supervisor.pid")
rm -f "$tmp/supervisor-stop"
out=$(m supervisor); sup_started "$linger"
check "a stub that stays after its child wrote supervisor-stop gets SIGKILL: supervisor-stop does not show a clean stop" \
  '[[ $out == *"supervisor: no exit after 1 s, SIGKILL"* ]] && [ -s "$tmp/supervisor-stop" ] && [ "$(session_count "$linger")" -eq 0 ]' 'sup_state "$linger"'
# A supervisor that waits for its ops command ignores SIGTERM. SIGKILL comes after SUPERVISOR_STOP_TIMEOUT, not
# after STOP_TIMEOUT.
m supervisor SUPERVISOR="sh test/stub-supervisor.sh $tmp stubborn" >/dev/null; sup_started
stubborn=$(cat "$tmp/supervisor.pid")
for _ in $(seq 30); do [ -s "$tmp/supervisor-stubborn" ] && break; sleep 0.1; done
check "the stubborn stub supervisor is ready" '[ -s "$tmp/supervisor-stubborn" ]'
start=$SECONDS
out=$(m supervisor STOP_TIMEOUT=30 SUPERVISOR_STOP_TIMEOUT=1)
took=$((SECONDS - start)); sup_started "$stubborn"; new=$(cat "$tmp/supervisor.pid")
check "supervisor kills a supervisor that ignores SIGTERM after SUPERVISOR_STOP_TIMEOUT, and starts one" '[[ $out == *"supervisor: no exit after 1 s, SIGKILL"* ]] && [ "$took" -lt 10 ] && [ "$(session_count "$stubborn")" -eq 0 ] && alive "$new" && [ "$new" != "$stubborn" ] && [ "$(sups)" -eq 1 ]' 'echo "took: $took s, $(sup_state "$stubborn")"'
pkill -KILL -s "$new"; for _ in $(seq 30); do [ "$(sups)" -eq 0 ] && break; sleep 0.1; done
out=$(m COMPOSE=true up); sup_started
check "up starts the supervisor when it does not run" 'alive "$(cat "$tmp/supervisor.pid")" && [ "$(cat "$tmp/supervisor.pid")" != "$new" ] && [ "$(sups)" -eq 1 ]' sup_state
lost=$(cat "$tmp/supervisor.pid"); rm -f "$tmp/supervisor.pid"
out=$(m COMPOSE=true up)
check "up starts no second supervisor when one runs outside the pid file" '[ "$(sups)" -eq 1 ] && [[ $out == *"supervisor: runs outside the pid file"* ]]' sup_state
out=$(m supervisor); sup_started "$lost"
check "supervisor stops a supervisor outside the pid file cleanly, and starts one" '[ "$(session_count "$lost")" -eq 0 ] && [[ $out != *SIGKILL* ]] && [ "$(sups)" -eq 1 ] && alive "$(cat "$tmp/supervisor.pid")"' 'sup_state "$lost"'
cur=$(cat "$tmp/supervisor.pid")
out=$(WATCHTOWER_RUN=1 m supervisor 2>&1); rc=$?
check "supervisor with the run marker fails, and stops and starts nothing" '[ $rc -ne 0 ] && [[ $out == *"supervisor: not started, WATCHTOWER_RUN is set"* ]] && alive "$cur" && [ "$(cat "$tmp/supervisor.pid")" = "$cur" ]'
pkill -KILL -s "$cur"; for _ in $(seq 30); do [ "$(sups)" -eq 0 ] && break; sleep 0.1; done
out=$(WATCHTOWER_RUN=1 m COMPOSE=true up 2>&1)
check "up with the run marker starts no supervisor" '[ "$(sups)" -eq 0 ]'
out=$(w up 2>&1)
check "up in a worktree starts no supervisor" '[ "$(sups)" -eq 0 ]'
: > "$tmp/supervisor.log"
out=$(w up WORKTREE_RUNNER=1 2>&1); sup_started
check "up WORKTREE_RUNNER=1 in a worktree starts a supervisor" '[ "$(sups)" -eq 1 ] && alive "$(cat "$tmp/supervisor.pid")"' sup_state
for _ in $(seq 30); do grep -q "^stub supervisor " "$tmp/supervisor.log" && break; sleep 0.1; done
check "the supervisor of a worktree gets WORKTREE_RUNNER=1 and no state of make in its env" '[ "$(grep "^stub env " "$tmp/supervisor.log")" = "stub env WORKTREE_RUNNER=1" ]'
# The up action of that supervisor: make up with WORKTREE_RUNNER=1 in the env, not on the command line.
out=$(WORKTREE_RUNNER=1 w up 2>&1)
check "make up with the env of a worktree supervisor keeps a runner alive" 'alive "$(cat "$tmp/runner.pid")" && [ "$(stubs)" -eq 1 ]'
m supervisor >/dev/null; sup_started; pkill -KILL -s "$(cat "$tmp/supervisor.pid")"; rm -f "$tmp/supervisor.pid"
# A reused pid (WT-521): the stand-in is alive, and its session has no "cli.ts supervise" process.
standin; echo "$q" > "$tmp/supervisor.pid"
out=$(m status 2>/dev/null)
check "status with the pid of a process whose session has no supervisor: no pid file line" \
  '[[ $out != *"supervisor: $q (pid file)"* && $out == *"supervisor: not running"* ]] && intact'
out=$(m COMPOSE=true up); sup_started
check "up with the pid of a process whose session has no supervisor: starts a supervisor, the process stays" \
  '[[ $out != *"supervisor: $q runs, not restarted"* ]] && intact && [ "$(cat "$tmp/supervisor.pid")" != "$q" ] && [ "$(sups)" -eq 1 ]' sup_state
m COMPOSE=true down >/dev/null; pkill -KILL -s "$(cat "$tmp/supervisor.pid")"
for _ in $(seq 30); do [ "$(sups)" -eq 0 ] && break; sleep 0.1; done
echo "$q" > "$tmp/supervisor.pid"
out=$(m supervisor); sup_started
check "supervisor with the pid of a process whose session has no supervisor: no stop of it, one new supervisor" \
  '[[ $out != *"supervisor: stopping $q"* ]] && intact && [ "$(cat "$tmp/supervisor.pid")" != "$q" ] && [ "$(sups)" -eq 1 ]' sup_state
pkill -KILL -s "$(cat "$tmp/supervisor.pid")"; for _ in $(seq 30); do [ "$(sups)" -eq 0 ] && break; sleep 0.1; done
pkill -KILL -s "$q"; rm -f "$tmp/supervisor.pid"

# The loop of the supervisor (scripts/supervisor-loop): an exit with 75 starts the supervisor again in the same
# session. A stop of the loop and another exit code end it.
# Waits up to 3 s for the shell text $1 to be true.
within3() { for _ in $(seq 30); do eval "$1" && return 0; sleep 0.1; done; return 1; }
# True when the process $1 has the marker of the loop in its env.
inloop() { tr '\0' '\n' <"/proc/$1/environ" 2>/dev/null | grep -qx SUPERVISOR_LOOP=1; }
# The "cli.ts supervise" processes of the stub supervisors of this test.
stub_child() {
  for p in $(pgrep -f "cli.ts supervise$"); do [ "$(readlink "/proc/$p/cwd" 2>/dev/null)" = "$checkout/packages/runner" ] && echo "$p"; done
}
loops() { pgrep -f "supervisor-loop sh test/stub-supervisor.sh $tmp( |$)" | wc -l; }
starts() { wc -l < "$tmp/supervisor-starts"; }
rm -f "$tmp/supervisor-starts" "$tmp/supervisor-restarted"; : > "$tmp/supervisor-starts"; : > "$tmp/supervisor.log"
# The second start of the stub waits on the hold file: no "cli.ts supervise" process runs while the loop starts the
# supervisor again.
: > "$tmp/supervisor-hold"
once="sh test/stub-supervisor.sh $tmp restart-once"
m supervisor SUPERVISOR="$once" >/dev/null
# make supervisor can end before the pid file is there. So each read of the pid file after a start without sup_started
# waits for it first.
within3 '[ -s "$tmp/supervisor.pid" ]'
loop=$(cat "$tmp/supervisor.pid")
within3 '[ "$(starts)" -eq 2 ]'
check "the loop leads the session of the supervisor, and the pid file has its pid" \
  '[ "$(ps -o sid= -p "$loop" | tr -d " ")" = "$loop" ] && [[ "$(tr "\0" " " <"/proc/$loop/cmdline")" == *"scripts/supervisor-loop $once"* ]] && [ "$(loops)" -eq 1 ]'
check "the supervisor exits with 75, and the loop starts it again in the same session" \
  '[ "$(starts)" -eq 2 ] && [ "$(cut -d" " -f2 "$tmp/supervisor-starts" | sort -u)" = "$loop" ] && grep -q "^supervisor-loop: the supervisor exited with 75" "$tmp/supervisor.log"'
out=$(m status 2>/dev/null)
check "status counts the loop as the supervisor while the loop starts the supervisor again" '[ -z "$(stub_child)" ] && [[ $out == *"supervisor: $loop (pid file)"* ]]'
out=$(m COMPOSE=true up SUPERVISOR="$once")
check "up starts no second loop while the loop starts the supervisor again" \
  '[[ $out == *"supervisor: $loop runs, not restarted"* ]] && [ "$(loops)" -eq 1 ] && [ "$(starts)" -eq 2 ] && [[ $out != *handover* ]]'
rm -f "$tmp/supervisor-hold"
within3 '[ -n "$(stub_child)" ]'
child=$(stub_child)
check "the new supervisor runs in the session of the loop, with the marker of the loop, and appends to the log" \
  '[ "$(ps -o sid= -p "$child" | tr -d " ")" = "$loop" ] && inloop "$child" && grep -q "^stub supervisor .* exits with 75$" "$tmp/supervisor.log" && within3 "grep -q \"^stub supervisor .* api \" \"$tmp/supervisor.log\""'
out=$(m COMPOSE=true up SUPERVISOR="$once")
check "up starts no second loop, and no handover for a supervisor in the loop" \
  '[[ $out == *"supervisor: $loop runs, not restarted"* ]] && [ "$(loops)" -eq 1 ] && [ "$(sups)" -eq 1 ] && [ "$(starts)" -eq 2 ] && [[ $out != *handover* ]]'
rm -f "$tmp/supervisor-stop"
out=$(m supervisor); sup_started "$loop"
new=$(cat "$tmp/supervisor.pid")
within3 '[ "$(starts)" -eq 3 ]'
check "supervisor stops the loop and its supervisor cleanly, the loop starts no supervisor again, and one new loop starts" \
  '[[ $out == *"supervisor: stopping $loop"* ]] && [ "$(session_count "$loop")" -eq 0 ] && [ -s "$tmp/supervisor-stop" ] && [[ $out != *SIGKILL* ]] && grep -q "^supervisor-loop: ends. A stop signal came." "$tmp/supervisor.log" && [ "$new" != "$loop" ] && alive "$new" && [ "$(loops)" -eq 1 ] && [ "$(sups)" -eq 1 ] && [ "$(starts)" -eq 3 ]' 'echo "loops: $(loops), starts: $(starts), $(sup_state "$loop")"'
m supervisor SUPERVISOR="sh test/stub-supervisor.sh $tmp fail" >/dev/null
within3 '[ -s "$tmp/supervisor.pid" ]'
failed=$(cat "$tmp/supervisor.pid")
within3 '[ "$(session_count "$failed")" -eq 0 ]'
check "the loop ends when the supervisor exits with another code, and no supervisor runs" \
  '[ "$(session_count "$failed")" -eq 0 ] && [ "$(sups)" -eq 0 ] && [ "$(starts)" -eq 4 ] && grep -q "^supervisor-loop: ends. The last exit code of the supervisor: 3.$" "$tmp/supervisor.log"'
rm -f "$tmp/supervisor.pid"
# A supervisor that exits with 75 on the SIGTERM of make supervisor: the stop of the loop wins, and the loop starts
# no supervisor again.
m supervisor SUPERVISOR="sh test/stub-supervisor.sh $tmp term-75" >/dev/null; sup_started
t75=$(cat "$tmp/supervisor.pid")
within3 '[ -n "$(stub_child)" ]'
before=$(starts)
out=$(m supervisor); sup_started "$t75"
new=$(cat "$tmp/supervisor.pid")
within3 '[ -n "$(stub_child)" ]'
sleep 0.5
check "supervisor stops a loop whose supervisor exits with 75 on SIGTERM: one new start, no start in the old loop" \
  '[ "$before" -eq 5 ] && [ "$(starts)" -eq 6 ] && [ "$(session_count "$t75")" -eq 0 ] && [[ $out != *SIGKILL* ]] && grep -q "^supervisor-loop: ends. A stop signal came. The last exit code of the supervisor: 75.$" "$tmp/supervisor.log" && [ "$(loops)" -eq 1 ] && [ "$(sups)" -eq 1 ]' 'echo "before: $before, starts: $(starts), loops: $(loops), $(sup_state "$t75")"'
pkill -KILL -s "$new"; within3 '[ "$(sups)" -eq 0 ]'
rm -f "$tmp/supervisor.pid"

# The loop with the real form of SUPERVISOR: tsx in the runner package with env -C. tsx gives the exit code of the
# script to the loop: 75 starts the script again, 0 ends the loop.
cat > "$tmp/exit-75-once.mjs" <<'EOF2'
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
const dir = process.argv[2];
appendFileSync(`${dir}/tsx-starts`, `${process.cwd()}\n`);
if (!existsSync(`${dir}/tsx-restarted`)) {
  writeFileSync(`${dir}/tsx-restarted`, "");
  process.exit(75);
}
EOF2
rm -f "$tmp/tsx-starts" "$tmp/tsx-restarted"
out=$(timeout 60 sh scripts/supervisor-loop env -C "$PWD/packages/runner" node_modules/.bin/tsx "$tmp/exit-75-once.mjs" "$tmp" 2>&1); rc=$?
check "the loop starts tsx again after its exit with 75, and ends after its exit with 0" \
  '[ $rc -eq 0 ] && [ "$(wc -l < "$tmp/tsx-starts")" -eq 2 ] && [ "$(sort -u "$tmp/tsx-starts")" = "$PWD/packages/runner" ] && [[ $out == *"supervisor-loop: the supervisor exited with 75. It starts again on the new code."* ]] && [[ $out == *"supervisor-loop: ends. The last exit code of the supervisor: 0."* ]]'

# A pull or a release can change scripts/supervisor-loop. After the exit with 75, the loop runs the new script with
# exec: the same pid and the same session, and the new script starts the supervisor again. The test changes a copy of
# the script as git does: a new file in its place.
mkdir -p "$tmp/loop"; cp scripts/supervisor-loop "$tmp/loop/supervisor-loop"
lp="SUPERVISOR_LOOP_SCRIPT=$tmp/loop/supervisor-loop"
rm -f "$tmp/supervisor-restarted" "$tmp/supervisor-hold" "$tmp/supervisor-stop"; : > "$tmp/supervisor-starts"; : > "$tmp/supervisor-hold-first"; : > "$tmp/supervisor.log"
m supervisor SUPERVISOR="$once" "$lp" >/dev/null
within3 '[ -s "$tmp/supervisor.pid" ]'
loop=$(cat "$tmp/supervisor.pid")
within3 '[ "$(starts)" -eq 1 ]'
{ head -n 1 "$tmp/loop/supervisor-loop"; echo 'echo "supervisor-loop: the new script in $$"'; tail -n +2 "$tmp/loop/supervisor-loop"; } > "$tmp/loop/new"
mv "$tmp/loop/new" "$tmp/loop/supervisor-loop"
rm -f "$tmp/supervisor-hold-first"
within3 '[ "$(starts)" -eq 2 ] && [ -n "$(stub_child)" ]'
child=$(stub_child)
check "the loop runs the new loop script after the exit with 75, with the same pid, session and pid file" \
  '[ "$(starts)" -eq 2 ] && grep -qx "supervisor-loop: the new script in $loop" "$tmp/supervisor.log" && [ "$(cat "$tmp/supervisor.pid")" = "$loop" ] && [ "$(cut -d" " -f2 "$tmp/supervisor-starts" | sort -u)" = "$loop" ] && [ "$(ps -o sid= -p "$child" | tr -d " ")" = "$loop" ] && inloop "$child" && [ "$(loops)" -eq 1 ]'
out=$(m supervisor SUPERVISOR="sh test/stub-supervisor.sh $tmp fail" "$lp")
check "supervisor stops the new loop script and its supervisor cleanly" \
  '[[ $out == *"supervisor: stopping $loop"* ]] && [ "$(session_count "$loop")" -eq 0 ] && [ -s "$tmp/supervisor-stop" ] && [[ $out != *SIGKILL* ]] && grep -q "^supervisor-loop: ends. A stop signal came." "$tmp/supervisor.log"'
within3 '[ "$(sups)" -eq 0 ]'
rm -f "$tmp/supervisor.pid"

# The handover (handover_supervisor): the supervisor of the release that brings the loop runs outside it. The stub
# of the old supervisor starts as the Makefile without the loop started it: the pid file has its own pid.
rm -f "$tmp/wait-started" "$tmp/ops-idle" "$tmp/supervisor-stop" "$tmp/supervisor-handover.pid"
setsid sh -c 'echo $$ > "$1/supervisor.pid"; exec sh test/stub-supervisor.sh "$1"' old "$tmp" </dev/null >>"$tmp/supervisor.log" 2>&1 &
disown
within3 '[ -n "$(stub_child)" ] && [ -s "$tmp/supervisor.pid" ]'
old=$(cat "$tmp/supervisor.pid")
wait_stub="sh test/stub-wait.sh $tmp"
out=$(m runner WAIT_OPS_IDLE="$wait_stub")
h=$(cat "$tmp/supervisor-handover.pid" 2>/dev/null)
within3 '[ -s "$tmp/wait-started" ]'
check "runner starts a handover in a session of its own for a supervisor outside the loop, and returns while the wait runs" \
  '[[ $out == *"supervisor: not in the loop: $(stub_child). The handover $h waits for the end of the ops run"* ]] && alive "$h" && [ "$(ps -o sid= -p "$h" | tr -d " ")" = "$h" ] && [ "$(wc -l < "$tmp/wait-started")" -eq 1 ] && alive "$old" && [ "$(sups)" -eq 1 ]'
out=$(m runner WAIT_OPS_IDLE="$wait_stub")
check "a second runner starts no second handover" \
  '[[ $out == *"supervisor: the handover $h runs, no second one"* ]] && [ "$(cat "$tmp/supervisor-handover.pid")" = "$h" ] && [ "$(wc -l < "$tmp/wait-started")" -eq 1 ] && alive "$old"'
out=$(m COMPOSE=true up WAIT_OPS_IDLE="$wait_stub")
check "up starts no second handover and no second supervisor while the handover waits" \
  '[[ $out == *"supervisor: the handover $h runs, no second one"* ]] && [[ $out == *"supervisor: $old runs, not restarted"* ]] && [ "$(wc -l < "$tmp/wait-started")" -eq 1 ] && [ "$(sups)" -eq 1 ]'
: > "$tmp/ops-idle"
for _ in $(seq 100); do alive "$h" || break; sleep 0.1; done
within3 '[ -s "$tmp/supervisor.pid" ]'
new=$(cat "$tmp/supervisor.pid")
within3 '[ -n "$(stub_child)" ]'
child=$(stub_child)
check "after the wait, the handover stops the old supervisor cleanly and starts the loop in its place" \
  '! alive "$h" && [ ! -e "$tmp/supervisor-handover.pid" ] && [ "$(session_count "$old")" -eq 0 ] && [ -s "$tmp/supervisor-stop" ] && ! grep -q SIGKILL "$tmp/supervisor.log" && [ "$new" != "$old" ] && [[ "$(tr "\0" " " <"/proc/$new/cmdline")" == *scripts/supervisor-loop* ]] && inloop "$child" && [ "$(sups)" -eq 1 ] && [ "$(loops)" -eq 1 ]'
rm -f "$tmp/wait-started"
out=$(m runner WAIT_OPS_IDLE="$wait_stub")
check "runner starts no handover for a supervisor in the loop" \
  '[[ $out != *handover* ]] && [ ! -e "$tmp/wait-started" ] && [ "$(cat "$tmp/supervisor.pid")" = "$new" ] && alive "$new"'
m supervisor >/dev/null; sup_started; pkill -KILL -s "$(cat "$tmp/supervisor.pid")"; rm -f "$tmp/supervisor.pid"
for _ in $(seq 30); do [ "$(sups)" -eq 0 ] && break; sleep 0.1; done
out=$(m runner WAIT_OPS_IDLE="$wait_stub")
check "runner starts no handover when no supervisor runs" '[[ $out != *handover* ]] && [ ! -e "$tmp/wait-started" ] && [ "$(sups)" -eq 0 ]'
# A supervisor that exits, for example with 75 in the loop, leaves an environ that cannot be read (201) or that is
# empty (202) between the scan and the read. The fake proc dir has both. The handover does not count them.
mkdir -p "$tmp/proc-sup/201" "$tmp/proc-sup/202"
for p in 201 202; do
  ln -s "$checkout/packages/runner" "$tmp/proc-sup/$p/cwd"
  printf 'node\0cli.ts\0supervise\0' > "$tmp/proc-sup/$p/cmdline"
done
: > "$tmp/proc-sup/202/environ"
out=$(m PROC="$tmp/proc-sup" WAIT_OPS_IDLE="$wait_stub" -f Makefile -f - hand <<<'hand: ; @$(supervisor_pids); $(handover_supervisor)' 2>"$tmp/hand.err")
check "the handover does not count a supervisor whose environ cannot be read or is empty, and starts nothing" \
  '[ "$out" = "$(printf "201\n202")" ] && [ ! -e "$tmp/supervisor-handover.pid" ] && [ ! -e "$tmp/wait-started" ] && [ ! -s "$tmp/hand.err" ]'
# A handover that writes its pid file late: the slow setsid. A supervisor outside the loop (203) has an environ without
# SUPERVISOR_LOOP=1. The wait of the handover fails after 1 s: the handover starts no supervisor, and its pid file stays
# long enough for the start to read it.
mkdir -p "$tmp/proc-sup/203"
ln -s "$checkout/packages/runner" "$tmp/proc-sup/203/cwd"
printf 'node\0cli.ts\0supervise\0' > "$tmp/proc-sup/203/cmdline"
printf 'PATH=/bin\0' > "$tmp/proc-sup/203/environ"
hand() { PATH="$tmp/slow-setsid:$PATH" m PROC="$tmp/proc-sup" WAIT_OPS_IDLE="sleep 1 && false" "$@" -f Makefile -f - hand <<<'hand: ; @$(handover_supervisor)'; }
# Waits up to 5 s for the end of the handover: its pid file goes away.
handover_ended() { for _ in $(seq 50); do [ ! -e "$tmp/supervisor-handover.pid" ] && ! pgrep -f "$tmp/supervisor-handover.pid" >/dev/null && return 0; sleep 0.1; done; return 1; }
: > "$tmp/supervisor.log"
out=$(hand); h=$(grep -o "^supervisor handover [0-9]*" "$tmp/supervisor.log" | head -n 1 | cut -d" " -f3); handover_ended
check "the handover start waits for the pid file of a slow start, and prints the pid of the handover" \
  '[ -n "$h" ] && [[ $out == *"supervisor: not in the loop: 203. The handover $h waits for the end of the ops run"* ]]' 'echo "handover: $h, out: $out"'
: > "$tmp/supervisor.log"
out=$(hand SUPERVISOR_START_TIMEOUT=1); handover_ended
check "the handover start says that no pid file came after SUPERVISOR_START_TIMEOUT" \
  '[[ $out == *"supervisor: not in the loop: 203. The handover has no pid file after 1 s. Log in $tmp/supervisor.log"* ]] && grep -q "^supervisor handover [0-9]*: waits" "$tmp/supervisor.log"' 'echo "out: $out"'
# A wait that fails at once, with no slow setsid: the handover can write and remove its pid file between two checks of
# the start. The start sees the end of the handover, and does not wait for SUPERVISOR_START_TIMEOUT.
: > "$tmp/supervisor.log"
t0=$(date +%s%N)
out=$(m PROC="$tmp/proc-sup" WAIT_OPS_IDLE=false SUPERVISOR_START_TIMEOUT=10 -f Makefile -f - hand \
  <<<'hand: ; @$(handover_supervisor)')
ms=$(( ($(date +%s%N) - t0) / 1000000 )); handover_ended
h=$(grep -o "^supervisor handover [0-9]*: the wait failed" "$tmp/supervisor.log" | head -n 1 | cut -d" " -f3 | tr -d :)
check "the handover start of a wait that fails at once ends before its timeout, and prints the handover pid" \
  '[ -n "$h" ] && [ "$ms" -lt 5000 ] && [[ $out == *"supervisor: not in the loop: 203. The handover $h "* ]] &&
   [[ $out != *"has no pid file"* ]]' \
  'echo "handover: $h, ms: $ms, out: $out"'

# The drain before the stop of the runner (WT-818). The stub drain records the team, whether the runner of the pid file
# still runs, and the api.
m -f Makefile -f - stop <<<'stop: ; @$(stop_runner)' >/dev/null
: > "$tmp/drain-calls"
out=$(m runner 2>&1)
check "runner with no runner of the checkout does not drain, and says why" \
  '[ ! -s "$tmp/drain-calls" ] && [[ $out == *"runner: no drain, no runner of this checkout runs."* ]] && alive "$(cat "$tmp/runner.pid")"'
old=$(cat "$tmp/runner.pid")
out=$(m runner WATCHTOWER_TEAM=NS 2>&1)
check "runner drains the runner of the team on the api of the runner, before the stop" \
  '[ "$(cat "$tmp/drain-calls")" = "drain team NS runner alive api http://localhost:$port" ] && ! alive "$old" && alive "$(cat "$tmp/runner.pid")"'
check "runner prints the drain before the stop" '[[ $out == *"stub drain"*"runner: stopping"* ]]'
old=$(cat "$tmp/runner.pid"); : > "$tmp/drain-calls"
out=$(m runner DRAIN=0 2>&1)
check "runner DRAIN=0 does not drain, says so, and restarts the runner" \
  '[ ! -s "$tmp/drain-calls" ] && [[ $out == *"runner: no drain, DRAIN=0."* ]] && ! alive "$old" && alive "$(cat "$tmp/runner.pid")"'
old=$(cat "$tmp/runner.pid"); : > "$tmp/drain-calls"
out=$(DRAIN_EXIT=130 m runner 2>&1); rc=$?
check "runner after a drain that exits 130 fails, and the runner neither stops nor restarts" \
  '[ $rc -ne 0 ] && [ -s "$tmp/drain-calls" ] && alive "$old" && [ "$(cat "$tmp/runner.pid")" = "$old" ] && [ "$(stubs)" -eq 1 ]'
: > "$tmp/drain-calls"; : > "$tmp/calls"
m COMPOSE="sh $tmp/compose" up >/dev/null
check "up drains the runner before the stop" '[ "$(cat "$tmp/drain-calls")" = "drain team WT runner alive api http://localhost:$port" ] && [ "$(cat "$tmp/calls")" = "compose without runner" ]'
old=$(cat "$tmp/runner.pid"); : > "$tmp/drain-calls"
out=$(m COMPOSE="sh $tmp/compose" up DRAIN=0 2>&1)
check "up DRAIN=0 does not drain, says so, and restarts the runner" \
  '[ ! -s "$tmp/drain-calls" ] && [[ $out == *"runner: no drain, DRAIN=0."* ]] && ! alive "$old" && alive "$(cat "$tmp/runner.pid")"'
old=$(cat "$tmp/runner.pid"); : > "$tmp/drain-calls"; : > "$tmp/calls"
out=$(DRAIN_EXIT=130 m COMPOSE="sh $tmp/compose" up 2>&1); rc=$?
check "up after a drain that exits 130 fails before compose, and the runner does not stop" \
  '[ $rc -ne 0 ] && [ -s "$tmp/drain-calls" ] && [ ! -s "$tmp/calls" ] && alive "$old" && [ "$(stubs)" -eq 1 ]'
: > "$tmp/drain-calls"
out=$(WATCHTOWER_RUN=1 m COMPOSE="sh $tmp/compose" up 2>&1); rc=$?
check "up with the run marker does not drain" '[ $rc -eq 0 ] && [ ! -s "$tmp/drain-calls" ] && alive "$old"'
m -f Makefile -f - stop <<<'stop: ; @$(stop_runner)' >/dev/null
: > "$tmp/drain-calls"
out=$(w up 2>&1)
check "up in a worktree with no runner does not drain, and says why" \
  '[ ! -s "$tmp/drain-calls" ] && [[ $out == *"runner: no drain, no runner of this checkout runs."* ]]'
w runner >/dev/null
: > "$tmp/drain-calls"
out=$(w up 2>&1)
check "up in a worktree with a runner drains it on the api of the worktree" '[ "$(cat "$tmp/drain-calls")" = "drain team WT runner alive api http://localhost:$port" ]'
m -f Makefile -f - stop <<<'stop: ; @$(stop_runner)' >/dev/null
sup=$(cat "$tmp/supervisor.pid" 2>/dev/null) && pkill -KILL -s "$sup"; rm -f "$tmp/supervisor.pid"
for _ in $(seq 30); do [ "$(sups)" -eq 0 ] && break; sleep 0.1; done
m runner >/dev/null

# Make exports each variable of its command line to its commands. The runner and the supervisor get none
# of them, also not one that the Makefile does not read (FOO), and no MAKE_ name of the state of make.
# The WATCHTOWER_ names stay (WT-187).
: > "$tmp/runner.log"; : > "$tmp/supervisor.log"
out=$(MAKE_TERMOUT=/dev/null MAKE_TERMERR=/dev/null m COMPOSE=true up STOP_TIMEOUT=5 FOO=1 2>&1)
logged "^stub runner "
for _ in $(seq 30); do grep -q "^stub supervisor " "$tmp/supervisor.log" && break; sleep 0.1; done
sup_started
check "up with command-line variables starts a runner and a supervisor" 'alive "$(cat "$tmp/runner.pid")" && [ "$(sups)" -eq 1 ]' sup_state
check "the runner gets no command-line variable of make, and keeps WATCHTOWER_API_URL" '! grep "^stub env " "$tmp/runner.log" && grep -q "api http://localhost:$port$" "$tmp/runner.log"'
check "the supervisor gets no command-line variable of make, and keeps WATCHTOWER_API_URL" '! grep "^stub env " "$tmp/supervisor.log" && grep -q "^stub supervisor .* api http://localhost:$port$" "$tmp/supervisor.log"'
m supervisor >/dev/null; sup_started; pkill -KILL -s "$(cat "$tmp/supervisor.pid")"; rm -f "$tmp/supervisor.pid"

# Make exports only a command-line variable with a name of the shell. Another name does not go into
# the env -u of the start: with X&true there, the shell starts env in the background, and env shows
# the whole env, with the token, on the terminal (WT-187).
: > "$tmp/runner.log"; : > "$tmp/supervisor.log"
out=$(WATCHTOWER_TOKEN=t-187 m COMPOSE=true up 'X&true=1' FOO=1 2>&1)
logged "^stub runner "
for _ in $(seq 30); do grep -q "^stub supervisor " "$tmp/supervisor.log" && break; sleep 0.1; done
sup_started
check "up with a command-line variable that is not a name of the shell starts a runner and a supervisor" 'alive "$(cat "$tmp/runner.pid")" && [ "$(sups)" -eq 1 ] && grep -q "^stub runner " "$tmp/runner.log"' sup_state
check "up with a command-line variable that is not a name of the shell shows no env" '! grep -q "^WATCHTOWER_TOKEN=" <<<"$out"'
check "up with a command-line variable that is not a name of the shell removes FOO" '! grep "^stub env FOO" "$tmp/runner.log" "$tmp/supervisor.log"'
m supervisor >/dev/null; sup_started; pkill -KILL -s "$(cat "$tmp/supervisor.pid")"; rm -f "$tmp/supervisor.pid"

# The state of make can also come from the shell env, not from the command line. The start removes it
# then too. e runs as m, with the state of make in the shell env, in the temp repo: a primary checkout,
# so the supervisor gets no WORKTREE_RUNNER=1. The Makefile sets WORKTREE, and make exports that value.
e() {
  WORKTREE=1 WORKTREE_RUNNER=1 DATA="$tmp" ENV_FILE="$tmp/env" PRIMARY_ENV_FILE="$tmp/primary-env" \
    MAKE_TERMOUT=/dev/null MAKE_TERMERR=/dev/null make --no-print-directory -C "$tmp/repo" -f "$PWD/Makefile" \
    RUNNER_CWD="$checkout/packages/runner" WATCHTOWER_API_URL="http://localhost:$port" STOP_TIMEOUT=1 \
    RUNNER="sh $PWD/test/stub-runner.sh $tmp" SUPERVISOR="sh $PWD/test/stub-supervisor.sh $tmp" \
    DRAIN_RUNNER="sh $PWD/test/stub-drain.sh $tmp" "$@"
}
: > "$tmp/runner.log"; : > "$tmp/supervisor.log"
e runner >/dev/null
logged "^stub runner "
check "runner with the state of make in the shell env starts a runner without it" 'grep -q "^stub runner .* api http://localhost:$port$" "$tmp/runner.log" && ! grep "^stub env " "$tmp/runner.log"'
e supervisor >/dev/null
for _ in $(seq 30); do grep -q "^stub supervisor " "$tmp/supervisor.log" && break; sleep 0.1; done
check "supervisor with the state of make in the shell env starts a supervisor without it" 'grep -q "^stub supervisor .* api http://localhost:$port$" "$tmp/supervisor.log" && ! grep "^stub env " "$tmp/supervisor.log"'
pkill -KILL -s "$(cat "$tmp/supervisor.pid")"; rm -f "$tmp/supervisor.pid"

# A failed pack of make up only warns: the stack and the runner still start.
out=$(m COMPOSE=true SEED=true RUNNER_PACKAGE=false up 2>&1); rc=$?
check "up goes on after a failed pack of the runner package, with a warning" '[ $rc -eq 0 ] && [[ $out == *"runner-package: warning, the pack failed"* ]]'
m -f Makefile -f - stop <<<'stop: ; @$(stop_runner)' >/dev/null

# make test runs pnpm test. The stub pnpm on PATH writes its args and its env to $tmp/pnpm.log and exits
# with PNPM_EXIT, so the checks do not run the real pnpm test, and this test does not run itself again.
mkdir -p "$tmp/pnpm-bin"
printf '%s\n' '{ echo "args $*"; env | sed "s/^/env /"; } > "$PNPM_LOG"' 'exit "${PNPM_EXIT:-0}"' > "$tmp/pnpm-bin/pnpm"
chmod +x "$tmp/pnpm-bin/pnpm"
t() { PATH="$tmp/pnpm-bin:$PATH" PNPM_LOG="$tmp/pnpm.log" make --no-print-directory "$@"; }
: > "$tmp/pnpm.log"
out=$(t test 2>&1); rc=$?
check "test runs pnpm test in the root, which has a test/ directory" '[ $rc -eq 0 ] && grep -qx "args test" "$tmp/pnpm.log" && [[ $out != *"Nothing to be done"* ]]' 'echo "$out"'
: > "$tmp/pnpm.log"
out=$(PNPM_EXIT=3 t test 2>&1); rc=$?
check "test exits not 0 when pnpm test fails" '[ $rc -ne 0 ] && grep -qx "args test" "$tmp/pnpm.log"' 'echo "rc $rc"'
: > "$tmp/pnpm.log"
WATCHTOWER_RUN=1 t -j1 test FOO=1 WATCHTOWER_TEAM=NS >/dev/null 2>&1
check "test FOO=1 gives pnpm no state of make and no FOO, and the WATCHTOWER_ names stay" \
  '! grep -E "^env (MAKEFLAGS|MFLAGS|MAKELEVEL|MAKEOVERRIDES|WORKTREE|FOO)=" "$tmp/pnpm.log" && grep -qx "env WATCHTOWER_RUN=1" "$tmp/pnpm.log" && grep -qx "env WATCHTOWER_TEAM=NS" "$tmp/pnpm.log"' \
  'grep -E "^env (MAKE|MFLAGS|WORKTREE|FOO|WATCHTOWER_)" "$tmp/pnpm.log"'
: > "$tmp/pnpm.log"
t test VITEST_MAX_WORKERS=6 SHELL_TEST_JOBS=8 >/dev/null 2>&1
check "test VITEST_MAX_WORKERS=6 SHELL_TEST_JOBS=8 gives pnpm both caps" \
  'grep -qx "env VITEST_MAX_WORKERS=6" "$tmp/pnpm.log" && grep -qx "env SHELL_TEST_JOBS=8" "$tmp/pnpm.log"' \
  'grep -E "^env (VITEST_MAX_WORKERS|SHELL_TEST_JOBS)=" "$tmp/pnpm.log"'
: > "$tmp/pnpm.log"
WORKTREE=1 WORKTREE_RUNNER=1 t test >/dev/null 2>&1
check "test in a worktree gives pnpm no WORKTREE" \
  'grep -qx "args test" "$tmp/pnpm.log" && ! grep -E "^env (MAKEFLAGS|MAKELEVEL|MAKEOVERRIDES|WORKTREE|WORKTREE_RUNNER)=" "$tmp/pnpm.log"' \
  'grep -E "^env (MAKE|WORKTREE)" "$tmp/pnpm.log"'

[ $fails -eq 0 ] && echo "all passed" || { echo "$fails failed"; exit 1; }
