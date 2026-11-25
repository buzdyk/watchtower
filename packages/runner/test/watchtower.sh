#!/bin/bash
# Checks bin/watchtower, the bin of the runner package (WT-794), with stubs of curl, pnpm and tsx. No api, no
# registry and no real runner are used. The stub curl serves the packages of $tmp/api, and GET /health gives the
# contract of $tmp/api/contract. The stub pnpm makes a stub tsx in the package. The stub tsx writes its arguments to
# $tmp/calls and runs until SIGTERM. For supervise, it exits with the next code of $tmp/supervise-codes. A code
# <code>:<contract> first installs the package of the contract, as the supervisor does before it exits with 75.
set -u
cd "$(dirname "$0")/../../.."
repo=$PWD
unset WATCHTOWER_RUN WATCHTOWER_BIN_PACKAGE
tmp=$(mktemp -d)
cleanup() {
  for f in "$tmp"/ws/.data/*.pid; do
    [ -f "$f" ] && kill -KILL "-$(cat "$f")" 2>/dev/null
  done
  # The stub tsx writes its pid to $tmp/pids: its command line has a relative path, with no $tmp in it.
  while read -r pid; do kill -KILL "$pid" 2>/dev/null; done <"$tmp/pids"
  pkill -KILL -f "$tmp/" 2>/dev/null
  rm -rf "$tmp"
}
trap cleanup EXIT
fails=0
check() {
  if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi
}

A=$(printf 'a%.0s' $(seq 64))
B=$(printf 'b%.0s' $(seq 64))
mkdir -p "$tmp/bin" "$tmp/api" "$tmp/ws" "$tmp/fixture"
: >"$tmp/calls"
: >"$tmp/pids"

# The stub curl: the last argument is the URL. It writes the Authorization header to $tmp/auth. The package of a
# contract has the ETag of $tmp/api/<contract>.digest, when that file exists. -I gives only the headers, and -D <file>
# writes them to the file.
cat >"$tmp/bin/curl" <<'EOF'
#!/bin/sh
head= dump= prev=
for arg; do
  url=$arg
  [ "$arg" = -I ] && head=1
  [ "$prev" = -D ] && dump=$arg
  prev=$arg
done
case "$*" in *"Authorization: Bearer "*) echo "$*" | sed 's/.*Authorization: Bearer \([^ ]*\).*/\1/' >"$STUB/auth" ;; esac
case "$url" in
  */health) [ -f "$STUB/api/contract" ] || exit 7; printf '{"ok":true,"contract":"%s"}' "$(cat "$STUB/api/contract")" ;;
  */runner-package\?contract=*)
    c=${url##*contract=}
    [ -f "$STUB/api/$c.tgz" ] || exit 22
    headers=$(printf 'HTTP/1.1 200 OK\r\ncontent-type: application/gzip\r\n'
      [ -f "$STUB/api/$c.digest" ] && printf 'ETag: "%s"\r\n' "$(cat "$STUB/api/$c.digest")")
    if [ -n "$head" ]; then echo "$url" >>"$STUB/heads"; printf '%s\r\n\r\n' "$headers"; exit 0; fi
    echo "$url" >>"$STUB/downloads"
    # $STUB/curl-hang holds a contract: its download waits until the file goes.
    while [ "$(cat "$STUB/curl-hang" 2>/dev/null)" = "$c" ]; do sleep 0.1; done
    [ -z "$dump" ] || printf '%s\r\n\r\n' "$headers" >"$dump"
    cat "$STUB/api/$c.tgz"
    ;;
  *) exit 22 ;;
esac
EOF
# The stub pnpm: fails with $STUB/pnpm-fail, hangs with $STUB/pnpm-hang. Else it makes the stub tsx.
cat >"$tmp/bin/pnpm" <<'EOF'
#!/bin/sh
echo "pnpm $* in $(pwd)" >>"$STUB/pnpm-calls"
[ -f "$STUB/pnpm-fail" ] && { echo "pnpm: failed" >&2; exit 1; }
[ -f "$STUB/pnpm-hang" ] && sleep 30
mkdir -p packages/runner/node_modules/.bin
cp "$STUB/tsx" packages/runner/node_modules/.bin/tsx
chmod +x packages/runner/node_modules/.bin/tsx
EOF
cat >"$tmp/tsx" <<'EOF'
#!/bin/sh
echo $$ >>"$STUB/pids"
echo "tsx $* cwd $(pwd) workspace $WATCHTOWER_WORKSPACE team $WATCHTOWER_TEAM mark ${WATCHTOWER_BIN_PACKAGE-unset}" >>"$STUB/calls"
echo "$2 WATCHTOWER_API_URL=${WATCHTOWER_API_URL-unset}" >>"$STUB/api-urls"
echo "$2 WATCHTOWER_CHECKOUT=${WATCHTOWER_CHECKOUT-unset}" >>"$STUB/checkouts"
if [ "$2" = supervise ]; then
  code=$(head -1 "$STUB/supervise-codes" 2>/dev/null)
  sed -i 1d "$STUB/supervise-codes" 2>/dev/null
  case "$code" in
    *:*) "$WATCHTOWER_HOME/current/bin/watchtower" install "${code#*:}" >/dev/null 2>&1; code=${code%%:*} ;;
  esac
  [ -n "$code" ] && [ "$code" != run ] && exit "$code"
fi
if [ -f "$STUB/ignore-term" ]; then trap '' TERM; else trap 'exit 0' TERM; fi
while :; do sleep 0.1; done
EOF
chmod +x "$tmp/bin/curl" "$tmp/bin/pnpm"

# pack <contract> [<bin>] [<digest>]: a package of the contract in the stub api, with the bin of the repo or <bin>. Its
# file DIGEST and the ETag of the api are <digest>, default the sha256 of the contract and the bin.
pack() {
  d="$tmp/fixture/$1"
  rm -rf "$d"
  mkdir -p "$d/bin" "$d/scripts" "$d/packages/runner/bin"
  echo "$1" >"$d/CONTRACT"
  if [ -n "${2:-}" ]; then printf '%s\n' "$2" >"$d/bin/watchtower"; else cp packages/runner/bin/watchtower "$d/bin/"; fi
  digest=${3:-$(cat "$d/CONTRACT" "$d/bin/watchtower" | sha256sum | cut -c1-64)}
  echo "$digest" >"$d/DIGEST"
  echo "$digest" >"$tmp/api/$1.digest"
  chmod 755 "$d/bin/watchtower"
  cp scripts/supervisor-loop "$d/scripts/"
  cp packages/runner/bin/prune "$d/packages/runner/bin/"
  tar -czf "$tmp/api/$1.tgz" -C "$d" .
}

export STUB=$tmp PATH="$tmp/bin:$PATH" WATCHTOWER_HOME="$tmp/home" WATCHTOWER_WORKSPACE="$tmp/ws" \
  WATCHTOWER_API_URL=http://api.test WATCHTOWER_TOKEN=secret WATCHTOWER_TEAM=NS WATCHTOWER_STOP_WAIT=2 WATCHTOWER_API_WAIT=2
w() { "$repo/packages/runner/bin/watchtower" "$@"; }
# tw runs w with a limit of 10 s, and exits 124 at the limit. A runner that holds the stdout of the bin then does not
# hang the test: timeout kills cat, which reads that stdout. With pipefail, the exit code is the code of the bin.
tw() { timeout 10 bash -c 'set -o pipefail; "$0" "$@" 2>&1 | cat' "$repo/packages/runner/bin/watchtower" "$@"; }
current() { readlink "$tmp/home/current"; }
packages() { ls "$tmp/home/packages" | wc -l; }
alive() { [ -n "$1" ] && kill -0 "$1" 2>/dev/null; }
pid_of() { cat "$tmp/ws/.data/$1.pid" 2>/dev/null; }
# waits up to 5 s for the condition $1.
until_() { for _ in $(seq 50); do eval "$1" && return 0; sleep 0.1; done; return 1; }

pack "$A"
pack "$B"

# --- install -------------------------------------------------------------------------------------------------------
out=$(w install nothex 2>&1); rc=$?
check "install refuses a contract that is not 64 hex characters, before a download" \
  '[ $rc -eq 1 ] && [[ $out == *"64 hex characters"* ]] && [ ! -e "$tmp/downloads" ]'

out=$(w install "$A" 2>&1); rc=$?
check "install makes the package of the contract current" \
  '[ $rc -eq 0 ] && [[ $(current) == "$tmp/home/packages/$A".* ]] && [ "$(cat "$tmp/home/current/CONTRACT")" = "$A" ]'
check "install gets the package of the contract from the api, with the token" \
  '[ "$(cat "$tmp/downloads")" = "http://api.test/runner-package?contract=$A" ] && [ "$(cat "$tmp/auth")" = secret ]'
check "install runs pnpm install --frozen-lockfile --prod for the runner in the new package" \
  'grep -qxF "pnpm install --frozen-lockfile --prod --filter @watchtower/runner... in $(current)" "$tmp/pnpm-calls"'
a1=$(current)

touch "$tmp/pnpm-fail"
out=$(w install "$B" 2>&1); rc=$?
rm -f "$tmp/pnpm-fail"
check "a failed install keeps the old package current, and removes the new directory" \
  '[ $rc -ne 0 ] && [[ $out == *"pnpm install of the package failed"* ]] && [ "$(current)" = "$a1" ] && [ "$(packages)" -eq 1 ]'

touch "$tmp/pnpm-hang"
(timeout -s KILL 2 "$repo/packages/runner/bin/watchtower" install "$B" >/dev/null 2>&1) 2>/dev/null; rc=$?
rm -f "$tmp/pnpm-hang"
pkill -KILL -f "$tmp/bin/pnpm" 2>/dev/null
check "a killed install keeps the old package current" '[ $rc -ne 0 ] && [ "$(current)" = "$a1" ] && [ -x "$a1/packages/runner/node_modules/.bin/tsx" ]'
out=$(tw runner); rc=$?
check "the old package stays runnable after a killed install" '[ $rc -ne 124 ] && [ $rc -eq 0 ] && alive "$(pid_of runner)"'
kill -TERM "-$(pid_of runner)"; until_ "! alive $(pid_of runner)"

out=$(w install "$B" 2>&1); rc=$?
check "the next install makes its package current, keeps the one before it and removes the directory of the killed install" \
  '[ $rc -eq 0 ] && [[ $(current) == "$tmp/home/packages/$B".* ]] && [ -d "$a1" ] && [ "$(packages)" -eq 2 ]'
b1=$(current)
w install "$A" >/dev/null 2>&1
check "an install removes the packages that are not current and not the one before it" \
  '[ "$(packages)" -eq 2 ] && [ -d "$b1" ] && [ ! -e "$a1" ]'
a2=$(current)

cp "$tmp/api/$B.tgz" "$tmp/api/$A.tgz.real" && mv "$tmp/api/$A.tgz" "$tmp/api/$A.tgz.keep" && cp "$tmp/api/$B.tgz" "$tmp/api/$A.tgz"
out=$(w install "$A" 2>&1); rc=$?
mv -f "$tmp/api/$A.tgz.keep" "$tmp/api/$A.tgz"; rm -f "$tmp/api/$A.tgz.real"
check "install refuses a package of another contract" '[ $rc -ne 0 ] && [[ $out == *"is not of contract $A"* ]] && [ "$(current)" = "$a2" ]'

F=$(printf 'f%.0s' $(seq 64))
echo "$F" >"$tmp/api/$A.digest"
out=$(w install "$A" 2>&1); rc=$?
cp "$tmp/fixture/$A/DIGEST" "$tmp/api/$A.digest"
check "install refuses a package whose DIGEST is not the ETag of the api" \
  '[ $rc -ne 0 ] && [[ $out == *"does not have the digest $F of the api"* ]] && [ "$(current)" = "$a2" ]'

out=$(w install "$(printf 'c%.0s' $(seq 64))" 2>&1); rc=$?
check "install fails when the api has no package of the contract" '[ $rc -ne 0 ] && [ "$(current)" = "$a2" ]'

# A SIGTERM right after the rename of the link: the stub mv renames, then sends SIGTERM to the bin.
mkdir -p "$tmp/mvbin"
printf '#!/bin/sh\n%s "$@" || exit\n[ "$1" = -T ] && kill -TERM $PPID\nexit 0\n' "$(command -v mv)" >"$tmp/mvbin/mv"
chmod +x "$tmp/mvbin/mv"
PATH="$tmp/mvbin:$PATH" w install "$B" >/dev/null 2>&1; rc=$?
check "a SIGTERM after the rename keeps the new package that is current" \
  '[ $rc -eq 143 ] && [[ $(current) == "$tmp/home/packages/$B".* ]] && [ "$(cat "$tmp/home/current/CONTRACT")" = "$B" ]'
w install "$A" >/dev/null 2>&1
a2=$(current)

# Two installs at the same time: the second waits for the first, and its prune does not remove the download of the first.
echo "$B" >"$tmp/curl-hang"
: >"$tmp/downloads"
w install "$B" >"$tmp/first.out" 2>&1 &
first=$!
until_ "[ -s \"$tmp/downloads\" ]"
out=$(WATCHTOWER_INSTALL_WAIT=1 timeout 10 "$repo/packages/runner/bin/watchtower" install "$A" 2>&1); rc=$?
check "an install fails when another install holds the lock for the wait, and removes no directory of it" \
  '[ $rc -ne 0 ] && [[ $out == *"another install runs"* ]] && [ "$(ls -d "$tmp/home/packages/$B".* 2>/dev/null | wc -l)" -ge 1 ]'
w install "$A" >"$tmp/second.out" 2>&1 &
second=$!
sleep 0.5
rm -f "$tmp/curl-hang"
wait "$first"; rc1=$?
wait "$second"; rc2=$?
check "an install waits for the install that runs, and both make their package current in turn" \
  '[ $rc1 -eq 0 ] && [ $rc2 -eq 0 ] && [ "$(cat "$tmp/home/current/CONTRACT")" = "$A" ] && [ "$(packages)" -eq 2 ]'
a2=$(current)

# Two installs with no watchtower runner between them: the runner and the supervisor still run in their package.
: >"$tmp/supervise-codes"
w runner >/dev/null 2>&1
w supervisor >/dev/null 2>&1
until_ "grep -q \"^tsx src/cli.ts supervise cwd $a2/\" \"$tmp/calls\""
w install "$B" >/dev/null 2>&1
w install "$A" >/dev/null 2>&1
w install "$B" >/dev/null 2>&1
check "an install keeps the package of the runner and of the supervisor that run, also when it is not the one before" \
  '[ -d "$a2" ] && [ -x "$a2/packages/runner/node_modules/.bin/tsx" ] && [ "$(packages)" -eq 3 ]'
kill -TERM "-$(pid_of runner)" "$(pid_of supervisor)"
until_ "! alive $(pid_of runner) && ! alive $(pid_of supervisor)"
w install "$A" >/dev/null 2>&1
check "an install removes the package when no runner and no supervisor run in it" '[ ! -e "$a2" ] && [ "$(packages)" -eq 2 ]'
a2=$(current)

# --- runner --------------------------------------------------------------------------------------------------------
w runner >/dev/null 2>&1
old=$(pid_of runner)
start=$(date +%s)
out=$(tw runner); rc=$?
took=$(($(date +%s) - start))
new=$(pid_of runner)
check "runner returns while the runner runs: the runner does not hold the stdout of the caller" '[ $rc -ne 124 ] && [ $rc -eq 0 ] && [ $took -lt 5 ] && alive "$new"'
check "runner writes the pid of the runner to .data/runner.pid" '[[ $out == *"runner: $new, package $a2, log in $tmp/ws/.data/runner.log"* ]]'
check "runner stops the runner before it" '[ -n "$old" ] && [ "$old" != "$new" ] && until_ "! alive $old"'
check "the runner leads its own session" '[ "$(ps -o sid= -p "$new" | tr -d " ")" = "$new" ]'
check "the runner runs serve in the current package, with the WATCHTOWER_WORKSPACE that is set as its checkout and the env of the caller" \
  'until_ "grep -qxF \"tsx src/cli.ts serve cwd $a2/packages/runner workspace $tmp/ws team NS mark unset\" \"$tmp/calls\""'

touch "$tmp/ignore-term"
w runner >/dev/null 2>&1
stubborn=$(pid_of runner)
rm -f "$tmp/ignore-term"
out=$(tw runner); rc=$?
check "runner kills a runner that does not stop after SIGTERM" '[ $rc -ne 124 ] && [ $rc -eq 0 ] && [[ $out == *"did not stop, SIGKILL"* ]] && until_ "! alive $stubborn"'

out=$(WATCHTOWER_RUN=1 w runner 2>&1); rc=$?
check "runner fails with WATCHTOWER_RUN and leaves the runner alive" '[ $rc -eq 1 ] && alive "$(pid_of runner)"'

# With no WATCHTOWER_WORKSPACE, the workspace is WATCHTOWER_HOME: .data/ is there, and the runner gets it.
: >"$tmp/calls"
out=$(env -u WATCHTOWER_WORKSPACE timeout 10 "$repo/packages/runner/bin/watchtower" runner 2>&1); rc=$?
home_runner=$(cat "$tmp/home/.data/runner.pid" 2>/dev/null)
check "with no WATCHTOWER_WORKSPACE, runner keeps .data/ in WATCHTOWER_HOME" \
  '[ $rc -eq 0 ] && alive "$home_runner" && [[ $out == *"log in $tmp/home/.data/runner.log"* ]]'
check "with no WATCHTOWER_WORKSPACE, the runner gets WATCHTOWER_HOME as its workspace" \
  'until_ "grep -qxF \"tsx src/cli.ts serve cwd $a2/packages/runner workspace $tmp/home team NS mark unset\" \"$tmp/calls\""'
kill -KILL "-$home_runner" 2>/dev/null
until_ "! alive $home_runner"

# WATCHTOWER_CHECKOUT: the top of the git checkout of the cwd of the bin, when it is not set. The runner reads the repo of
# a team token from its origin.
proj=$tmp/project
git init -q "$proj" && mkdir -p "$proj/sub"
checkout_of() { # <cwd> [env args]: the WATCHTOWER_CHECKOUT that the runner of a bin started in <cwd> gets.
  local dir=$1; shift
  : >"$tmp/checkouts"
  (cd "$dir" && env "$@" timeout 10 "$repo/packages/runner/bin/watchtower" runner >/dev/null 2>&1)
  until_ "grep -q '^serve ' \"$tmp/checkouts\"" && grep '^serve ' "$tmp/checkouts" | tail -1
}
got=$(checkout_of "$proj/sub" -u WATCHTOWER_CHECKOUT)
check "with no WATCHTOWER_CHECKOUT, the runner gets the top of the git checkout of the cwd of the bin" \
  '[ "$got" = "serve WATCHTOWER_CHECKOUT=$proj" ]'
got=$(checkout_of "$proj/sub" WATCHTOWER_CHECKOUT=/srv/set)
check "a WATCHTOWER_CHECKOUT that is set stays" '[ "$got" = "serve WATCHTOWER_CHECKOUT=/srv/set" ]'
nogit=$(mktemp -d)
got=$(checkout_of "$nogit" -u WATCHTOWER_CHECKOUT GIT_CEILING_DIRECTORIES="$(dirname "$nogit")")
check "outside a git checkout, the runner gets no WATCHTOWER_CHECKOUT" '[ "$got" = "serve WATCHTOWER_CHECKOUT=unset" ]'
rm -rf "$nogit"
kill -KILL "-$(pid_of runner)" 2>/dev/null

# With no WATCHTOWER_API_URL, the runner and the supervisor get the default api of the bin, not the default of the cli.
: >"$tmp/api-urls"
printf '1\n' >"$tmp/supervise-codes"
out=$(env -u WATCHTOWER_API_URL timeout 10 "$repo/packages/runner/bin/watchtower" runner 2>&1); rc=$?
check "with no WATCHTOWER_API_URL, runner gives the runner http://watchtower:8100" \
  '[ $rc -eq 0 ] && until_ "grep -qxF \"serve WATCHTOWER_API_URL=http://watchtower:8100\" \"$tmp/api-urls\""'
env -u WATCHTOWER_API_URL timeout 10 "$repo/packages/runner/bin/watchtower" supervise >/dev/null 2>&1
check "with no WATCHTOWER_API_URL, supervise gives the supervisor http://watchtower:8100" \
  'grep -qxF "supervise WATCHTOWER_API_URL=http://watchtower:8100" "$tmp/api-urls"'

# --- supervisor ----------------------------------------------------------------------------------------------------
: >"$tmp/calls"
# The first supervisor installs the package of B, then exits with 75.
printf '75:%s\nrun\n' "$B" >"$tmp/supervise-codes"
before=$(current)
out=$(tw supervisor); rc=$?
loop=$(pid_of supervisor)
check "supervisor starts the loop of the supervisor, detached" '[ $rc -ne 124 ] && [ $rc -eq 0 ] && alive "$loop" && [ "$(ps -o sid= -p "$loop" | tr -d " ")" = "$loop" ]'
check "the loop starts the supervisor again after the exit code 75" 'until_ "[ \$(grep -c \"^tsx src/cli.ts supervise \" \"$tmp/calls\") -eq 2 ]" && alive "$loop"'
supervises() { grep "^tsx src/cli.ts supervise " "$tmp/calls" | sed -n "$1p"; }
check "the supervisor after the exit code 75 runs in the package that the supervisor before it installed" \
  '[[ $(current) == "$tmp/home/packages/$B".* ]] && [[ $(supervises 1) == *" cwd $before/packages/runner "* ]] &&
   [[ $(supervises 2) == *" cwd $(current)/packages/runner "* ]]'
out=$(tw supervisor)
check "supervisor starts no second loop" '[[ $out == *"supervisor: runs, $loop"* ]] && [ "$(pid_of supervisor)" = "$loop" ]'
kill -TERM "$loop"
until_ "! alive $loop"

: >"$tmp/calls"
printf '1\n' >"$tmp/supervise-codes"
w supervisor >/dev/null 2>&1
loop=$(pid_of supervisor)
check "the loop ends after another exit code, and starts no supervisor again" \
  'until_ "! alive $loop" && sleep 0.3 && [ "$(grep -c "^tsx src/cli.ts supervise " "$tmp/calls")" -eq 1 ]'

# --- the bin of the package ----------------------------------------------------------------------------------------
pack "$B" '#!/bin/sh
echo "bin of the package: $*"'
w install "$B" >/dev/null 2>&1
out=$(tw runner)
check "a command other than install runs the bin of the current package" '[ "$out" = "bin of the package: runner" ]'
pack "$A"
out=$(w install "$A" 2>&1); rc=$?
check "install runs its own bin, so a package with another bin is replaced" '[ $rc -eq 0 ] && [ "$(cat "$tmp/home/current/CONTRACT")" = "$A" ]'

# --- start ---------------------------------------------------------------------------------------------------------
kill -KILL "-$(pid_of runner)" 2>/dev/null
rm -rf "$tmp/home" "$tmp/ws/.data"
mkdir -p "$tmp/ws/.data"
echo "$A" >"$tmp/api/contract"
# The pid files of an earlier start of the container, with the pids of processes that are not the runner and not the
# loop now: their command lines do not have the words that alive of the bin looks for.
sleep 300 &
stale_runner=$!
sleep 300 &
stale_loop=$!
echo "$stale_runner" >"$tmp/ws/.data/runner.pid"
echo "$stale_loop" >"$tmp/ws/.data/supervisor.pid"
printf 'run\n' >"$tmp/supervise-codes"
: >"$tmp/calls"
out=$(tw start); rc=$?
check "start installs the package of the contract of the api when no package is current" \
  '[ $rc -eq 0 ] && [ "$(cat "$tmp/home/current/CONTRACT")" = "$A" ]'
check "start starts the runner and the supervisor" 'alive "$(pid_of runner)" && alive "$(pid_of supervisor)"'
check "start does not stop the process of a stale pid file, and does not count it as the runner or the loop" \
  'alive "$stale_runner" && alive "$stale_loop" && [ "$(pid_of runner)" != "$stale_runner" ] && [ "$(pid_of supervisor)" != "$stale_loop" ]'
kill "$stale_runner" "$stale_loop"
# serves: the number of stub runners that run serve. loops: the number of loops of the supervisor.
serves() {
  n=0
  while read -r p; do tr '\0' ' ' 2>/dev/null <"/proc/$p/cmdline" | grep -q "cli.ts serve" && n=$((n + 1)); done <"$tmp/pids"
  echo "$n"
}
loops() { pgrep -fc "$tmp/home/current/scripts/supervisor-loop"; }
runner1=$(pid_of runner)
loop1=$(pid_of supervisor)
a3=$(current)
dl=$(wc -l <"$tmp/downloads")
out=$(tw start); rc=$?
check "start run two times stops the first runner, and leaves one runner and one loop of the supervisor" \
  '[ $rc -eq 0 ] && until_ "! alive $runner1" && alive "$(pid_of runner)" && [ "$(pid_of runner)" != "$runner1" ] &&
   [ "$(pid_of supervisor)" = "$loop1" ] && alive "$loop1" && until_ "[ \$(serves) -eq 1 ] && [ \$(loops) -eq 1 ]"'
check "start installs nothing when the current package has the contract and the digest of the api" '[ $rc -eq 0 ] && [ "$(current)" = "$a3" ] && [ "$(wc -l <"$tmp/downloads")" -eq "$dl" ]'
# The bin of the repo hands off to the bin of the package with the mark WATCHTOWER_BIN_PACKAGE. The runner and the
# supervisor of the two starts must not get the mark.
check "start gives the mark of the hand-off to no runner and no supervisor" \
  'until_ "[ \$(grep -c \"^tsx src/cli.ts \(serve\|supervise\) \" \"$tmp/calls\") -ge 2 ]" && ! grep -q " mark [^u]" "$tmp/calls"'
# The supervisor runs watchtower runner with the bin of the feature, in its own env. That bin hands off to the bin of
# the current package. The loop of the two starts above is of the first start, which had no package and so no hand-off.
# The loop here is of a supervisor command that the bin of the repo hands off to the bin of the package.
kill -TERM "$(pid_of supervisor)"
until_ "! alive $(pid_of supervisor)"
out=$(tw supervisor); rc=$?
loop=$(pid_of supervisor)
check "the supervisor command of the bin of the repo hands off, and starts a loop" \
  '[ $rc -eq 0 ] && [ "$loop" != "$loop1" ] && alive "$loop" && [[ $out == *"supervisor: $loop, log in"* ]]'
tr '\0' '\n' <"/proc/$loop/environ" | grep -v '^WATCHTOWER_HOME=' >"$tmp/loop-env"
mkdir -p "$tmp/marker"
cp -R "$a3/." "$tmp/marker/"
printf '#!/bin/sh\necho "bin of the marker: $*"\n' >"$tmp/marker/bin/watchtower"
mkdir -p "$tmp/home2"
ln -s "$tmp/marker" "$tmp/home2/current"
mapfile -t loop_env <"$tmp/loop-env"
out=$(env -i "${loop_env[@]}" WATCHTOWER_HOME="$tmp/home2" "$repo/packages/runner/bin/watchtower" runner 2>&1)
check "the bin of the feature, in the env of the supervisor, hands off to the bin of the current package" \
  '[ "$out" = "bin of the marker: runner" ]'
rm -f "$tmp/api/contract"
out=$(tw start); rc=$?
check "start keeps the package and starts the runner when the api does not answer" \
  '[ $rc -eq 0 ] && [[ $out == *"does not answer, so the package stays as it is"* ]] && [ "$(current)" = "$a3" ] && alive "$(pid_of runner)"'

C=$(printf 'c%.0s' $(seq 64))
echo "$C" >"$tmp/api/contract"
out=$(tw start); rc=$?
check "start keeps the package and starts the runner when the install fails" \
  '[ $rc -eq 0 ] && [[ $out == *"the install failed, so the package stays as it is"* ]] && [ "$(current)" = "$a3" ] && alive "$(pid_of runner)"'

# A release of WT that changes the runner and not the contract: the package of the api has the same contract and
# another digest.
echo "$A" >"$tmp/api/contract"
D1=$(printf '1%.0s' $(seq 64))
pack "$A" "" "$D1"
dl=$(wc -l <"$tmp/downloads")
out=$(tw start); rc=$?
check "start installs the package of the api when it has the contract of the current package and another digest" \
  '[ $rc -eq 0 ] && [ "$(current)" != "$a3" ] && [ "$(cat "$tmp/home/current/DIGEST")" = "$D1" ] &&
   [ "$(wc -l <"$tmp/downloads")" -eq $((dl + 1)) ] && alive "$(pid_of runner)"'
a4=$(current)
rm -f "$a4/DIGEST"
dl=$(wc -l <"$tmp/downloads")
out=$(tw start); rc=$?
check "start installs the package of the api when the current package has no DIGEST" \
  '[ $rc -eq 0 ] && [ "$(current)" != "$a4" ] && [ "$(cat "$tmp/home/current/DIGEST")" = "$D1" ] && [ "$(wc -l <"$tmp/downloads")" -eq $((dl + 1)) ]'
a5=$(current)
rm -f "$tmp/api/$A.digest"
dl=$(wc -l <"$tmp/downloads")
out=$(tw start); rc=$?
check "start installs nothing when the api gives no ETag and the contract is the same" \
  '[ $rc -eq 0 ] && [ "$(current)" = "$a5" ] && [ "$(wc -l <"$tmp/downloads")" -eq "$dl" ]'

# A runner that does not start: the stub setsid fails for serve. The supervisor still starts, and start exits with the
# code of the runner.
kill -KILL "-$(pid_of runner)" 2>/dev/null
kill -TERM "$(pid_of supervisor)"
until_ "! alive $(pid_of supervisor)"
mkdir -p "$tmp/setsidbin"
printf '#!/bin/sh\ncase "$*" in *" serve"*) exit 1 ;; esac\nexec %s "$@"\n' "$(command -v setsid)" >"$tmp/setsidbin/setsid"
chmod +x "$tmp/setsidbin/setsid"
out=$(PATH="$tmp/setsidbin:$PATH" tw start); rc=$?
check "start starts the supervisor also when the runner does not start, and exits with the code of the runner" \
  '[ $rc -ne 0 ] && [ $rc -ne 124 ] && [[ $out == *"runner: no pid in"* ]] && ! alive "$(pid_of runner)" && alive "$(pid_of supervisor)"'

kill -KILL "-$(pid_of runner)" "-$(pid_of supervisor)" 2>/dev/null
rm -rf "$tmp/home" "$tmp/api/contract"
out=$(tw start); rc=$?
check "start with no package and no api fails, and says to run start when the api serves the package" \
  '[ $rc -eq 1 ] && [[ $out == *"no package is installed in $tmp/home, so no runner starts. Run watchtower start when the api"* ]] && [[ $out != *"not found"* ]]'

[ $fails -eq 0 ] && echo "all passed" || { echo "$fails failed"; exit 1; }
