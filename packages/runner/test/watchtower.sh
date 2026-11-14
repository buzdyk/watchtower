#!/bin/bash
# Checks bin/watchtower, the bin of the runner package (WT-794), with stubs of curl, pnpm and tsx. No api, no
# registry and no real runner are used. The stub curl serves the packages of $tmp/api, and GET /health gives the
# contract of $tmp/api/contract. The stub pnpm makes a stub tsx in the package. The stub tsx writes its arguments to
# $tmp/calls and runs until SIGTERM. For supervise, it exits with the next code of $tmp/supervise-codes.
set -u
cd "$(dirname "$0")/../../.."
repo=$PWD
unset WATCHTOWER_RUN WATCHTOWER_BIN_PACKAGE
tmp=$(mktemp -d)
cleanup() {
  for f in "$tmp"/ws/.data/*.pid; do
    [ -f "$f" ] && kill -KILL "-$(cat "$f")" 2>/dev/null
  done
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

# The stub curl: the last argument is the URL. It writes the Authorization header to $tmp/auth.
cat >"$tmp/bin/curl" <<'EOF'
#!/bin/sh
for arg; do url=$arg; done
case "$*" in *"Authorization: Bearer "*) echo "$*" | sed 's/.*Authorization: Bearer \([^ ]*\).*/\1/' >"$STUB/auth" ;; esac
case "$url" in
  */health) [ -f "$STUB/api/contract" ] || exit 7; printf '{"ok":true,"contract":"%s"}' "$(cat "$STUB/api/contract")" ;;
  */runner-package\?contract=*)
    echo "$url" >>"$STUB/downloads"
    c=${url##*contract=}
    [ -f "$STUB/api/$c.tgz" ] || exit 22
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
echo "tsx $* cwd $(pwd) workspace $WATCHTOWER_WORKSPACE team $WATCHTOWER_TEAM" >>"$STUB/calls"
if [ "$2" = supervise ]; then
  code=$(head -1 "$STUB/supervise-codes" 2>/dev/null)
  sed -i 1d "$STUB/supervise-codes" 2>/dev/null
  [ -n "$code" ] && [ "$code" != run ] && exit "$code"
fi
if [ -f "$STUB/ignore-term" ]; then trap '' TERM; else trap 'exit 0' TERM; fi
while :; do sleep 0.1; done
EOF
chmod +x "$tmp/bin/curl" "$tmp/bin/pnpm"

# pack <contract> [<bin>]: a package of the contract in the stub api, with the bin of the repo or <bin>.
pack() {
  d="$tmp/fixture/$1"
  rm -rf "$d"
  mkdir -p "$d/bin" "$d/scripts" "$d/packages/runner/bin"
  echo "$1" >"$d/CONTRACT"
  if [ -n "${2:-}" ]; then printf '%s\n' "$2" >"$d/bin/watchtower"; else cp packages/runner/bin/watchtower "$d/bin/"; fi
  chmod 755 "$d/bin/watchtower"
  cp scripts/supervisor-loop "$d/scripts/"
  cp packages/runner/bin/prune "$d/packages/runner/bin/"
  tar -czf "$tmp/api/$1.tgz" -C "$d" .
}

export STUB=$tmp PATH="$tmp/bin:$PATH" WATCHTOWER_HOME="$tmp/home" WATCHTOWER_WORKSPACE="$tmp/ws" \
  WATCHTOWER_API_URL=http://api.test WATCHTOWER_TOKEN=secret WATCHTOWER_TEAM=NS WATCHTOWER_STOP_WAIT=2 WATCHTOWER_API_WAIT=2
w() { "$repo/packages/runner/bin/watchtower" "$@"; }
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
out=$(w runner 2>&1); rc=$?
check "the old package stays runnable after a killed install" '[ $rc -eq 0 ] && alive "$(pid_of runner)"'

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

out=$(w install "$(printf 'c%.0s' $(seq 64))" 2>&1); rc=$?
check "install fails when the api has no package of the contract" '[ $rc -ne 0 ] && [ "$(current)" = "$a2" ]'

# --- runner --------------------------------------------------------------------------------------------------------
w runner >/dev/null 2>&1
old=$(pid_of runner)
start=$(date +%s)
out=$(w runner 2>&1); rc=$?
took=$(($(date +%s) - start))
new=$(pid_of runner)
check "runner returns while the runner runs: the runner does not hold the stdout of the caller" '[ $rc -eq 0 ] && [ $took -lt 5 ] && alive "$new"'
check "runner writes the pid of the runner to .data/runner.pid" '[[ $out == *"runner: $new, package $a2, log in $tmp/ws/.data/runner.log"* ]]'
check "runner stops the runner before it" '[ -n "$old" ] && [ "$old" != "$new" ] && until_ "! alive $old"'
check "the runner leads its own session" '[ "$(ps -o sid= -p "$new" | tr -d " ")" = "$new" ]'
check "the runner runs serve in the current package, with the workspace as its checkout and the env of the caller" \
  'until_ "grep -qxF \"tsx src/cli.ts serve cwd $a2/packages/runner workspace $tmp/ws team NS\" \"$tmp/calls\""'

touch "$tmp/ignore-term"
w runner >/dev/null 2>&1
stubborn=$(pid_of runner)
rm -f "$tmp/ignore-term"
out=$(w runner 2>&1); rc=$?
check "runner kills a runner that does not stop after SIGTERM" '[ $rc -eq 0 ] && [[ $out == *"did not stop, SIGKILL"* ]] && until_ "! alive $stubborn"'

out=$(WATCHTOWER_RUN=1 w runner 2>&1); rc=$?
check "runner fails with WATCHTOWER_RUN and leaves the runner alive" '[ $rc -eq 1 ] && alive "$(pid_of runner)"'

# --- supervisor ----------------------------------------------------------------------------------------------------
: >"$tmp/calls"
printf '75\nrun\n' >"$tmp/supervise-codes"
out=$(w supervisor 2>&1); rc=$?
loop=$(pid_of supervisor)
check "supervisor starts the loop of the supervisor, detached" '[ $rc -eq 0 ] && alive "$loop" && [ "$(ps -o sid= -p "$loop" | tr -d " ")" = "$loop" ]'
check "the loop starts the supervisor again after the exit code 75" 'until_ "[ \$(grep -c \"^tsx src/cli.ts supervise \" \"$tmp/calls\") -eq 2 ]" && alive "$loop"'
out=$(w supervisor 2>&1)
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
out=$(w runner 2>&1)
check "a command other than install runs the bin of the current package" '[ "$out" = "bin of the package: runner" ]'
pack "$A"
out=$(w install "$A" 2>&1); rc=$?
check "install runs its own bin, so a package with another bin is replaced" '[ $rc -eq 0 ] && [ "$(cat "$tmp/home/current/CONTRACT")" = "$A" ]'

# --- start ---------------------------------------------------------------------------------------------------------
kill -KILL "-$(pid_of runner)" 2>/dev/null
rm -rf "$tmp/home" "$tmp/ws/.data"
mkdir -p "$tmp/ws/.data"
echo "$A" >"$tmp/api/contract"
# A pid file of an earlier start, with the pid of a process that is not the runner now.
sleep 60 &
other=$!
echo "$other" >"$tmp/ws/.data/runner.pid"
printf 'run\n' >"$tmp/supervise-codes"
out=$(w start 2>&1); rc=$?
check "start installs the package of the contract of the api when no package is current" \
  '[ $rc -eq 0 ] && [ "$(cat "$tmp/home/current/CONTRACT")" = "$A" ]'
check "start starts the runner and the supervisor" 'alive "$(pid_of runner)" && alive "$(pid_of supervisor)"'
check "start does not stop the process of a pid file of an earlier start" 'alive "$other" && [ "$(pid_of runner)" != "$other" ]'
kill "$other"
a3=$(current)
dl=$(wc -l <"$tmp/downloads")
out=$(w start 2>&1); rc=$?
check "start installs nothing when the current package has the contract of the api" '[ $rc -eq 0 ] && [ "$(current)" = "$a3" ] && [ "$(wc -l <"$tmp/downloads")" -eq "$dl" ]'
rm -f "$tmp/api/contract"
out=$(w start 2>&1); rc=$?
check "start keeps the package and starts the runner when the api does not answer" \
  '[ $rc -eq 0 ] && [[ $out == *"does not answer, so the package stays as it is"* ]] && [ "$(current)" = "$a3" ] && alive "$(pid_of runner)"'

[ $fails -eq 0 ] && echo "all passed" || { echo "$fails failed"; exit 1; }
