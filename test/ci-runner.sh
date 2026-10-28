#!/bin/bash
# Checks scripts/ci-runner/setup and scripts/ci-runner/remove with a stub colima and a stub
# launchctl on PATH. No real VM. The stubs write each call to $STATE/calls, one line for each.
# The stub colima keeps the state of the VM in $STATE:
#   running        the profile runs.
#   vm/<path>      the files of the VM. "test -f" and "test -x" look here.
#   groups         the groups of the VM user.
#   active/<unit>  the systemd units that run.
# The stub launchctl keeps the loaded LaunchAgents in $STATE/loaded/<label>.
set -u
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
fails=0

check() {
  if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi
}

mkdir -p "$tmp/bin" "$tmp/nocolima"
cat >"$tmp/bin/colima" <<'EOF'
#!/bin/bash
s=$STATE
echo "colima $*" >>"$s/calls"
case "$1" in
status) [ -e "$s/running" ] ;;
start) touch "$s/running" ;;
delete) rm -rf "$s/running" "$s/vm" "$s/active" "$s/groups" ;;
ssh)
  shift 4 # --profile ci --
  mkdir -p "$s/vm" "$s/active"
  case "$1 ${2:-}" in
  "test -f") [ -f "$s/vm$3" ] ;;
  "test -x") [ -x "$s/vm$3" ] ;;
  "id -un") echo ciuser ;;
  "id -nG") cat "$s/groups" 2>/dev/null || echo ciuser ;;
  "cat "*) cat "$s/vm$2" ;;
  "systemctl is-active") [ -e "$s/active/$4" ] ;;
  "sudo install") mkdir -p "$s/vm$6" ;;
  "sudo usermod") echo "ciuser docker" >"$s/groups" ;;
  "sudo systemctl") if [ "$3" = enable ]; then touch "$s/active/$5"; fi ;;
  "sudo bash") # write_vm_file: $6 is the path, $7 the content.
    f="$s/vm$6"; mkdir -p "$(dirname "$f")"
    if [ -f "$f" ] && [ "$(cat "$f")" = "$7" ]; then echo same; else printf '%s\n' "$7" >"$f"; echo new; fi ;;
  "bash -c")
    case "$4" in
    _) # the download: $5 is the runner dir.
      touch "$s/vm$5/config.sh" && chmod +x "$s/vm$5/config.sh" ;;
    *) # in_runner: $4 is the runner dir, then the command.
      d="$s/vm$4"; shift 4
      case "$*" in
      "./config.sh --unattended"*) touch "$d/.runner" ;;
      "./config.sh remove"*) rm -f "$d/.runner" ;;
      "sudo ./svc.sh install"*) echo actions.runner.svc >"$d/.service" ;;
      "sudo ./svc.sh uninstall") rm -f "$d/.service" ;;
      "sudo ./svc.sh start") touch "$s/active/actions.runner.svc" ;;
      "sudo ./svc.sh stop") rm -f "$s/active/actions.runner.svc" ;;
      esac ;;
    esac ;;
  esac ;;
esac
EOF
cat >"$tmp/bin/launchctl" <<'EOF'
#!/bin/bash
s=$STATE
echo "launchctl $*" >>"$s/calls"
mkdir -p "$s/loaded"
case "$1" in
print) [ -e "$s/loaded/${2##*/}" ] ;;
bootstrap) l=${3##*/}; touch "$s/loaded/${l%.plist}" ;;
bootout) [ -e "$s/loaded/${2##*/}" ] && rm "$s/loaded/${2##*/}" ;;
esac
EOF
chmod +x "$tmp/bin/colima" "$tmp/bin/launchctl"
cp "$tmp/bin/launchctl" "$tmp/nocolima/"

export STATE="$tmp/state" HOME="$tmp/home" RUNNER_NAME=mini
mkdir -p "$STATE" "$HOME"
label=com.buzdyk.watchtower.colima-ci
plist="$HOME/Library/LaunchAgents/$label.plist"
token_page='https://github.com/buzdyk/watchtower/settings/actions/runners/new?arch=arm64&os=linux'
sha=670adb2f268fe21dcbb58b3db0e0aa9d5b3bddfe2c651481336e561ff86de945

# run <script> [args]: a run with the stubs and a fresh calls file. Sets out and rc.
run() {
  local script=$1; shift
  : >"$STATE/calls"
  out=$(PATH="$tmp/bin:$PATH" bash "scripts/ci-runner/$script" "$@" 2>&1)
  rc=$?
}
called() { grep -qF -- "$1" "$STATE/calls"; }
# in_order <text>...: each text is in the calls file, after the text before it.
in_order() {
  local last=0 n
  for t in "$@"; do
    n=$(grep -nF -- "$t" "$STATE/calls" | head -1 | cut -d: -f1)
    [ -n "$n" ] && [ "$n" -gt "$last" ] || return 1
    last=$n
  done
}
reset() { rm -rf "$STATE" "$HOME" && mkdir -p "$STATE" "$HOME"; }

: >"$STATE/calls"
out=$(PATH="$tmp/nocolima:/usr/bin:/bin" bash scripts/ci-runner/setup tok 2>&1); rc=$?
check "setup, colima not on PATH: fails with brew install colima" '[ $rc -ne 0 ] && [[ $out == *"brew install colima"* ]]'
out=$(PATH="$tmp/nocolima:/usr/bin:/bin" bash scripts/ci-runner/remove tok 2>&1); rc=$?
check "remove, colima not on PATH: fails with brew install colima" '[ $rc -ne 0 ] && [[ $out == *"brew install colima"* ]]'

run setup
check "setup with no token and no profile: fails with the token page" '[ $rc -ne 0 ] && [[ $out == *"$token_page"* ]]'
check "setup with no token and no profile: no change" '! called "colima start" && ! called "launchctl bootstrap"'
touch "$STATE/running"
run setup
check "setup with no token and no runner: fails with the token page" '[ $rc -ne 0 ] && [[ $out == *"$token_page"* ]]'
check "setup with no token and no runner: no change" '! called "launchctl bootstrap" && ! called "sudo install"'
reset

run setup tok
check "setup: exits 0" '[ $rc -eq 0 ]'
check "setup with no profile: starts it with the resources" \
  'called "colima start --profile ci --arch aarch64 --cpu 4 --memory 8 --disk 100"'
check "setup, LaunchAgent: the plist runs colima start --profile ci at login" \
  'grep -q "<string>$label</string>" "$plist" && grep -q "<key>RunAtLoad</key>" "$plist" &&
   tr -d " \n" <"$plist" | grep -qF "<string>$tmp/bin/colima</string><string>start</string><string>--profile</string><string>ci</string></array>"'
check "setup, LaunchAgent: loaded" "called \"launchctl bootstrap gui/$(id -u) $plist\""
check "setup, runner: downloads the pinned linux-arm64 runner and checks its SHA-256" \
  'called "actions-runner-linux-arm64-2.338.2.tar.gz $sha" && called "sha256sum -c"'
check "setup, runner: registers with the labels and the name" \
  'called "./config.sh --unattended --url https://github.com/buzdyk/watchtower --token tok --labels self-hosted,linux,arm64 --name mini"'
check "setup, runner: the user in the group docker, then the service installed and started" \
  'in_order "./config.sh --unattended" "sudo usermod -aG docker ciuser" "sudo ./svc.sh install ciuser" "sudo ./svc.sh start"'
check "setup, cleanup: a weekly timer runs docker system prune -af --filter until=168h" \
  'grep -qx "ExecStart=/usr/bin/docker system prune -af --filter until=168h" "$STATE/vm/etc/systemd/system/docker-prune.service" &&
   grep -qx "OnCalendar=weekly" "$STATE/vm/etc/systemd/system/docker-prune.timer" &&
   called "sudo systemctl enable --now docker-prune.timer"'

cp "$plist" "$tmp/plist.first"
run setup
check "setup, second run with no token: exits 0 and changes nothing" \
  '[ $rc -eq 0 ] && ! grep -q "^do" <<<"$out"'
check "setup with the profile running: does not start it again" '! called "colima start"'
check "setup, runner registered: no download and no registration" '! called "sudo install" && ! called "config.sh"'
check "setup, second run: the plist has the same content and is not loaded again" \
  'cmp -s "$plist" "$tmp/plist.first" && ! called "launchctl bootstrap"'
check "setup, second run: the cleanup timer stays" '! called "systemctl enable"'

echo old >"$plist"
run setup
check "setup, LaunchAgent: a different plist is replaced with the same content and loaded" \
  '[ $rc -eq 0 ] && cmp -s "$plist" "$tmp/plist.first" && called "launchctl bootstrap"'

rm "$STATE/active/actions.runner.svc"
run setup
check "setup, runner registered and the service stopped: starts it, with no token" \
  '[ $rc -eq 0 ] && called "sudo ./svc.sh start" && ! called "config.sh"'

# The VM is lost: the profile runs again with an empty VM.
rm -rf "$STATE/vm" "$STATE/active" "$STATE/groups"
run setup tok2
check "setup with the profile running and no runner: makes the runner again" \
  '[ $rc -eq 0 ] && ! called "colima start" && called "--token tok2" && called "sudo ./svc.sh start"'

run remove
check "remove with no token: fails and changes nothing" \
  '[ $rc -ne 0 ] && [[ $out == *"settings/actions/runners"* ]] && ! called "colima delete"'
run remove rtok
check "remove: stops and uninstalls the service, removes the runner, the LaunchAgent and the profile" \
  "[ \$rc -eq 0 ] && in_order 'sudo ./svc.sh stop' 'sudo ./svc.sh uninstall' './config.sh remove --token rtok' \
    'launchctl bootout gui/$(id -u)/$label' 'colima delete --profile ci'"
check "remove: the plist is gone" '[ ! -e "$plist" ]'

[ $fails -eq 0 ] && echo "all passed" || { echo "$fails failed"; exit 1; }
