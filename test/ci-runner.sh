#!/bin/bash
# Checks scripts/ci-runner/setup and scripts/ci-runner/remove with a stub colima and a stub
# launchctl on PATH. No real VM. The stubs write each call to $STATE/calls, one line for each.
# The stub colima keeps the state of the VM in $STATE:
#   version        the first line of "colima version". With no file: "colima version 0.10.0".
#   missing        the tools that are not in the VM, one on each line. "sudo apt-get install"
#                  removes them. With no file: the VM has all the tools.
#   aptfail        each "sudo apt-get" fails with 100.
#   profile        the profile exists. "colima list --json" shows it.
#   running        the profile runs.
#   sshfail        each colima ssh fails with 255.
#   sshflaky       each colima ssh fails with 255, but "colima ssh -- true" passes.
#   depsfail       the next installdependencies.sh fails, one time.
#   configfail     the next config.sh --unattended fails, one time.
#   realdl         the download runs its real body, with the stub curl of $tmp/vmbin.
#   vm/<path>      the files of the VM. "test -f", "test -x" and the "sh -c" file probe look here.
#   groups         the groups of the VM user.
#   active/<unit>  the systemd units that run.
#   github/<name>  the registrations on GitHub. They stay when the VM goes. Delete one to mark
#                  the registration as deleted by GitHub, with .runner still in the VM.
# The stub launchctl keeps the loaded LaunchDaemons in $STATE/loaded/<label>.
# The stub sudo writes "sudo <command>" to $STATE/calls and runs the command, but not chown.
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
version) if [ -e "$s/version" ]; then cat "$s/version"; else echo "colima version 0.10.0"; fi
  echo "git commit: abc" ;;
status) [ -e "$s/running" ] ;;
list) if [ -e "$s/profile" ] || [ -e "$s/running" ]; then echo '{"name":"ci","status":"Stopped"}'; fi ;;
start) touch "$s/profile" "$s/running" ;;
delete) rm -rf "$s/profile" "$s/running" "$s/vm" "$s/active" "$s/groups" ;;
ssh)
  [ ! -e "$s/sshfail" ] || exit 255
  shift 4 # --profile ci --
  [ ! -e "$s/sshflaky" ] || [ "$*" = true ] || exit 255
  mkdir -p "$s/vm" "$s/active"
  case "$1 ${2:-}" in
  "true ") ;;
  "test -f") [ -f "$s/vm$3" ] ;;
  "test -x") [ -x "$s/vm$3" ] ;;
  "sh -c")
    case "$3" in
    *"command -v"*) # the tool probe: the tools are $5 and after.
      shift 4
      for t in "$@"; do grep -qx "$t" "$s/missing" 2>/dev/null && echo "$t"; done
      echo end ;;
    *) if [ -f "$s/vm$5" ]; then echo yes; else echo no; fi ;; # vm_has: $5 is the path.
    esac ;;
  "sudo apt-get")
    [ ! -e "$s/aptfail" ] || { echo "apt-get fails" >&2; exit 100; }
    if [ "$3" = install ]; then
      shift 4 # sudo apt-get install -y
      for t in "$@"; do grep -vx "$t" "$s/missing" >"$s/missing.new"; mv "$s/missing.new" "$s/missing"; done
    fi ;;
  "touch "*) touch "$s/vm$2" ;;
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
    _) # the download: $3 is the body, $5 the runner dir, $6 the URL, $7 the SHA-256.
      if [ -e "$s/realdl" ]; then
        PATH="$(dirname "$0")/../vmbin:$PATH" bash -c "$3" _ "$s/vm$5" "$6" "$7"
      else
        touch "$s/vm$5/config.sh" && chmod +x "$s/vm$5/config.sh"
      fi ;;
    *) # in_runner: $4 is the runner dir, then the command.
      d="$s/vm$4"; shift 4
      case "$*" in
      "sudo ./bin/installdependencies.sh")
        if [ -e "$s/depsfail" ]; then rm "$s/depsfail"; echo "installdependencies fails" >&2; exit 1; fi ;;
      "./config.sh --unattended"*) # Like the real one: it fails when the VM has a local registration.
        if [ -e "$s/configfail" ]; then rm "$s/configfail"; echo "Http response code: NotFound" >&2; exit 1; fi
        all="$*"; name=${all##*--name }; mkdir -p "$s/github"
        if [ -e "$d/.runner" ] || [ -e "$d/.runner_migrated" ]; then
          echo "Cannot configure the runner because it is already configured" >&2; exit 1
        fi
        if [ -e "$s/github/$name" ] && [[ " $* " != *" --replace "* ]]; then
          echo "A runner exists with the same name" >&2; exit 1
        fi
        touch "$s/github/$name" "$d/.credentials" "$d/.credentials_rsaparams"; echo "$name" >"$d/.runner" ;;
      "rm -"*|"sh -c "*) (cd "$d" && "$@") ;; # rm, and the move of the registration files.
      "./config.sh remove"*)
        # Like the real one: it reads .runner only, and fails without it.
        [ -f "$d/.runner" ] || { echo "Not configured" >&2; exit 1; }
        rm -f "$s/github/$(cat "$d/.runner")" "$d/.runner" ;;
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
cat >"$tmp/bin/sudo" <<'EOF'
#!/bin/bash
echo "sudo $*" >>"$STATE/calls"
[ "$1" = chown ] || exec "$@"
EOF
# The stub curl of the VM: "curl -fsSL -o <file> <url>" copies $tmp/runner.tar.gz to <file>.
mkdir -p "$tmp/vmbin" "$tmp/tarball/bin"
cat >"$tmp/vmbin/curl" <<'EOF'
#!/bin/bash
cp "$(dirname "$0")/../runner.tar.gz" "$3"
EOF
printf '#!/bin/sh\n' >"$tmp/tarball/config.sh"
printf '#!/bin/sh\n' >"$tmp/tarball/bin/installdependencies.sh"
chmod +x "$tmp/vmbin/curl" "$tmp/tarball/config.sh" "$tmp/tarball/bin/installdependencies.sh"
tar czf "$tmp/runner.tar.gz" -C "$tmp/tarball" .
tarball_sha=$(sha256sum "$tmp/runner.tar.gz" | cut -d" " -f1)
chmod +x "$tmp/bin/colima" "$tmp/bin/launchctl" "$tmp/bin/sudo"
cp "$tmp/bin/launchctl" "$tmp/bin/sudo" "$tmp/nocolima/"

label=com.buzdyk.watchtower.colima-ci
export STATE="$tmp/state" HOME="$tmp/home" RUNNER_NAME=mini DAEMON_PLIST="$tmp/home/LaunchDaemons/$label.plist"
mkdir -p "$STATE" "$HOME"
plist=$DAEMON_PLIST
old_agent="$HOME/Library/LaunchAgents/$label.plist"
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
reset() { rm -rf "$STATE" "$HOME" && mkdir -p "$STATE" "$HOME/LaunchDaemons"; }

# docs/ci.md runs the scripts as commands, not with bash: each one must be executable in git.
check "setup and remove: executable in git" \
  '[ "$(git ls-files -s scripts/ci-runner/setup scripts/ci-runner/remove | cut -c1-6 | sort -u)" = 100755 ]'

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
check "setup with no profile: starts it with the resources and no mounts" \
  'grep -qx "colima start --profile ci --activate=false --arch aarch64 --cpu 4 --memory 8 --disk 100 --mount none" "$STATE/calls"'
check "setup, LaunchDaemon: the plist runs colima start --profile ci with the resources and no mounts at boot, as the user" \
  'grep -q "<string>$label</string>" "$plist" && tr -d " \n" <"$plist" | grep -qF "<key>RunAtLoad</key><true/>" &&
   tr -d " \n" <"$plist" | grep -qF "<key>UserName</key><string>$(id -un)</string>" &&
   tr -d " \n" <"$plist" | grep -qF "<key>HOME</key><string>$HOME</string>" &&
   tr -d " \n" <"$plist" | grep -qF "<key>AbandonProcessGroup</key><true/>" &&
   tr -d " \n" <"$plist" | grep -qF "<string>$tmp/bin/colima</string><string>start</string><string>--profile</string><string>ci</string><string>--activate=false</string><string>--arch</string><string>aarch64</string><string>--cpu</string><string>4</string><string>--memory</string><string>8</string><string>--disk</string><string>100</string><string>--mount</string><string>none</string></array>"'
check "setup, LaunchDaemon: written and loaded with sudo, owned by root" \
  "in_order \"sudo tee $plist\" \"sudo chown root:wheel $plist\" \"sudo launchctl bootstrap system $plist\""
check "setup, runner: downloads the pinned linux-arm64 runner and checks its SHA-256" \
  'called "actions-runner-linux-arm64-2.338.2.tar.gz $sha" && called "sha256sum -c"'
check "setup, runner: registers with the labels and the name" \
  'called "./config.sh --unattended --replace --url https://github.com/buzdyk/watchtower --token tok --labels self-hosted,linux,arm64 --name mini"'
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
check "setup, LaunchDaemon: a different plist is replaced with the same content and loaded" \
  '[ $rc -eq 0 ] && cmp -s "$plist" "$tmp/plist.first" && called "launchctl bootstrap"'

mkdir -p "$(dirname "$old_agent")" && echo old >"$old_agent"
run setup
check "setup, the LaunchAgent of an earlier setup: deletes it" \
  "[ \$rc -eq 0 ] && [ ! -e \"\$old_agent\" ] && called \"launchctl bootout gui/$(id -u)/$label\""

rm "$STATE/active/actions.runner.svc"
run setup
check "setup, runner registered and the service stopped: starts it, with no token" \
  '[ $rc -eq 0 ] && called "sudo ./svc.sh start" && ! called "config.sh"'

rm "$STATE/loaded/$label"
run setup
check "setup, LaunchDaemon: the plist is the same and the daemon is not loaded: loads it" \
  "[ \$rc -eq 0 ] && called \"sudo launchctl bootstrap system $plist\""

unit="$STATE/vm/etc/systemd/system/docker-prune.service"
echo old >"$unit"
run setup
check "setup, cleanup: a changed unit file is written again and systemd reloads it" \
  '[ $rc -eq 0 ] && grep -qx "ExecStart=/usr/bin/docker system prune -af --filter until=168h" "$unit" &&
   in_order "sudo systemctl daemon-reload" "sudo systemctl enable --now docker-prune.timer"'

# GitHub deleted the registration (14 days offline). The VM keeps .runner and .credentials*.
rd="$STATE/vm/opt/actions-runner"
rm "$STATE/github/mini"
check "setup, before the run again: .runner and .credentials* in the VM, no registration on GitHub" \
  '[ -f "$rd/.runner" ] && [ -f "$rd/.credentials" ] && [ -f "$rd/.credentials_rsaparams" ] && [ ! -e "$STATE/github/mini" ] &&
   [ -e "$STATE/active/actions.runner.svc" ]'
run setup tok3
check "setup, local registration and a token: exits 0 and registers again" \
  '[ $rc -eq 0 ] && [[ $out == *"do  register the runner mini again"* ]]'
check "setup, local registration and a token: stops the service, moves the five files to the backup, then config.sh" \
  'in_order "sudo ./svc.sh stop" ".registration-backup .runner .runner_migrated .credentials .credentials_migrated .credentials_rsaparams" "./config.sh --unattended"'
check "setup, local registration and a token: config.sh gets --replace and the new token" \
  'called "./config.sh --unattended --replace --url https://github.com/buzdyk/watchtower --token tok3 --labels self-hosted,linux,arm64 --name mini"'
check "setup, local registration and a token: the registration is on GitHub and the service runs" \
  '[ -e "$STATE/github/mini" ] && [ -e "$STATE/active/actions.runner.svc" ] && in_order "./config.sh --unattended" "sudo ./svc.sh start"'
check "setup, local registration and a token: config.sh passes, the backup is deleted" \
  'in_order "./config.sh --unattended" "rm -rf .registration-backup" && [ ! -e "$rd/.registration-backup" ]'
check "setup, local registration and a token: no download" '! called "sudo install" && ! called "installdependencies"'
run setup
check "setup, second run with no token after the registration again: changes nothing" \
  '[ $rc -eq 0 ] && ! grep -q "^do" <<<"$out" && ! called "config.sh"'
check "setup, local registration and no token: says ok, no config.sh" \
  '[[ $out == *"ok  the VM has a local registration of the runner"* ]] && ! called "config.sh"'

rm "$STATE/active/actions.runner.svc"
run setup tok4
check "setup, local registration, a token and the service stopped: stops it, registers, starts it" \
  '[ $rc -eq 0 ] && in_order "sudo ./svc.sh stop" ".registration-backup .runner" "--token tok4" "sudo ./svc.sh start"'

# The runner writes .runner_migrated and .credentials_migrated next to .runner and .credentials.
# config.sh does not configure over .runner_migrated. The service reads .runner only.
cp "$rd/.runner" "$rd/.runner_migrated" && cp "$rd/.credentials" "$rd/.credentials_migrated"
rm "$STATE/github/mini"
run setup tok5
check "setup, .runner_migrated and a token: registers again and deletes the migrated files" \
  '[ $rc -eq 0 ] && [ -e "$STATE/github/mini" ] && [ -e "$STATE/active/actions.runner.svc" ] &&
   [ ! -e "$rd/.runner_migrated" ] && [ ! -e "$rd/.credentials_migrated" ]'
mv "$rd/.runner" "$rd/.runner_migrated" && mv "$rd/.credentials" "$rd/.credentials_migrated"
run setup
check "setup, only .runner_migrated and no token: no local registration, fails with the token page" \
  '[ $rc -ne 0 ] && [[ $out != *"ok  the VM has a local registration"* ]] && [[ $out == *"$token_page"* ]] &&
   ! called "config.sh" && ! called "launchctl bootstrap"'
run setup tok6
check "setup, only .runner_migrated and a token: registers again and deletes the migrated files" \
  '[ $rc -eq 0 ] && [[ $out == *"do  register the runner mini again"* ]] && [ -f "$rd/.runner" ] &&
   [ ! -e "$rd/.runner_migrated" ] && [ ! -e "$rd/.credentials_migrated" ]'

# A new version of the runner, a token, and the download fails: the service runs again.
touch "$STATE/depsfail"
RUNNER_VERSION=2.339.0 run setup tokdl
check "setup, local registration, a token and the download fails: exits non-zero, keeps the registration, the service runs" \
  '[ $rc -ne 0 ] && [[ $out == *"the install of the runner 2.339.0 fails"* ]] && [ -f "$rd/.runner" ] &&
   [ -e "$STATE/active/actions.runner.svc" ] && ! called "config.sh --unattended"'

# A new version of the runner and a token: the service stops before the download.
RUNNER_VERSION=2.339.0 run setup tokv
check "setup, a new runner version and a token: stops the service, downloads, registers again, starts it" \
  '[ $rc -eq 0 ] && in_order "sudo ./svc.sh stop" "sudo install" ".registration-backup .runner" "--token tokv" "sudo ./svc.sh start"'

# A bad or expired token: config.sh fails after the move of the local registration.
touch "$STATE/configfail"
run setup tokbad
check "setup, local registration and config.sh fails: exits non-zero, puts the registration back, the service runs" \
  '[ $rc -ne 0 ] && [[ $out == *"config.sh fails"* ]] && [ -f "$rd/.runner" ] && [ -f "$rd/.credentials" ] &&
   [ ! -e "$rd/.registration-backup" ] && [ -e "$STATE/active/actions.runner.svc" ] &&
   in_order "./config.sh --unattended" "sudo ./svc.sh start"'
run setup toknew
check "setup after a failed config.sh, a new token: registers the runner again and starts the service" \
  '[ $rc -eq 0 ] && [[ $out == *"do  register the runner mini again"* ]] && [ -f "$rd/.runner" ] &&
   [ ! -e "$rd/.registration-backup" ] && [ -e "$STATE/github/mini" ] && [ -e "$STATE/active/actions.runner.svc" ]'

# A run stopped between the move to the backup and the end of config.sh (Ctrl-C, or a lost
# colima ssh): the registration is only in the backup, and the service is stopped.
interrupt() {
  mkdir "$rd/.registration-backup" && mv "$rd/.runner" "$rd/.credentials" "$rd/.credentials_rsaparams" "$rd/.registration-backup/" &&
    rm "$STATE/active/actions.runner.svc"
}
interrupt
touch "$STATE/configfail"
run setup tokbad2
check "setup, registration only in the backup and config.sh fails: puts the registration back, the service runs" \
  '[ $rc -ne 0 ] && [ -f "$rd/.runner" ] && [ -f "$rd/.credentials" ] && [ ! -e "$rd/.registration-backup" ] &&
   [ -e "$STATE/active/actions.runner.svc" ]'
interrupt
run setup tokgood
check "setup, registration only in the backup and a good token: registers again and deletes the backup" \
  '[ $rc -eq 0 ] && [[ $out == *"do  register the runner mini again"* ]] && [ -f "$rd/.runner" ] &&
   [ ! -e "$rd/.registration-backup" ] && [ -e "$STATE/active/actions.runner.svc" ] && called "--token tokgood"'
interrupt
run setup
check "setup, registration only in the backup and no token: puts it back and starts the service, no config.sh" \
  '[ $rc -eq 0 ] && [[ $out == *"do  put the local registration back"* ]] && [ -f "$rd/.runner" ] &&
   [ -f "$rd/.credentials" ] && [ ! -e "$rd/.registration-backup" ] && [ -e "$STATE/active/actions.runner.svc" ] &&
   ! called "config.sh"'
interrupt
touch "$STATE/depsfail"
RUNNER_VERSION=2.340.0 run setup tokdl2
check "setup, registration only in the backup, a token and the download fails: puts the registration back, the service runs" \
  '[ $rc -ne 0 ] && [[ $out == *"the install of the runner 2.340.0 fails"* ]] && [ -f "$rd/.runner" ] &&
   [ -f "$rd/.credentials" ] && [ ! -e "$rd/.registration-backup" ] && [ -e "$STATE/active/actions.runner.svc" ] &&
   ! called "config.sh"'
# A restore that stopped: .runner is back, .credentials and .credentials_rsaparams are only in the backup.
interrupt
mv "$rd/.registration-backup/.runner" "$rd/"
touch "$STATE/configfail"
run setup tokbad3
check "setup, a restore that stopped, a token and config.sh fails: keeps the files of the old backup" \
  '[ $rc -ne 0 ] && [ -f "$rd/.runner" ] && [ -f "$rd/.credentials" ] && [ -f "$rd/.credentials_rsaparams" ] &&
   [ ! -e "$rd/.registration-backup" ] && [ -e "$STATE/active/actions.runner.svc" ]'

# The VM is lost: the profile runs again with an empty VM. GitHub keeps the registration.
rm -rf "$STATE/vm" "$STATE/active" "$STATE/groups"
run setup tok2
check "setup with the profile running and no runner: makes the runner again, with --replace" \
  '[ $rc -eq 0 ] && ! called "colima start" && called "--token tok2" && called "sudo ./svc.sh start"'

run remove
check "remove with no token: fails and changes nothing" \
  '[ $rc -ne 0 ] && [[ $out == *"settings/actions/runners"* ]] && ! called "colima delete"'
run remove rtok
check "remove: stops and uninstalls the service, removes the runner, the LaunchDaemon and the profile" \
  "[ \$rc -eq 0 ] && in_order 'sudo ./svc.sh stop' 'sudo ./svc.sh uninstall' './config.sh remove --token rtok' \
    'sudo launchctl bootout system/$label' 'colima delete --profile ci --force --data'"
check "remove: the plist is gone" '[ ! -e "$plist" ]'

# A profile that exists and does not run.
reset
run setup tok
rm -f "$STATE/running"
run setup
check "setup with no token and the profile stopped: starts it and does not register again" \
  '[ $rc -eq 0 ] && called "colima start --profile ci --activate=false" && ! called "--arch" && ! called "config.sh --unattended"'
rm -f "$STATE/running"
run remove rtok
check "remove with the profile stopped: starts it, removes the runner, then deletes the profile" \
  '[ $rc -eq 0 ] && in_order "colima start --profile ci" "./config.sh remove --token rtok" "colima delete"'

# remove with only .runner_migrated: config.sh remove reads .runner only, so it does not run.
reset
run setup tok
mv "$STATE/vm/opt/actions-runner/.runner" "$STATE/vm/opt/actions-runner/.runner_migrated"
run remove rtok
check "remove with only .runner_migrated: no config.sh remove, deletes the profile" \
  '[ $rc -eq 0 ] && ! called "config.sh remove" && called "colima delete"'

# No profile.
reset
run remove rtok
check "remove with no profile: exits 0 and says to remove the runner by hand" \
  '[ $rc -eq 0 ] && [[ $out == "you"*"settings/actions/runners"*"by hand"* ]] && ! called "config.sh" && ! called "colima delete"'

# The Colima version.
reset
echo "colima version 0.9.1" >"$STATE/version"
run setup tok
check "setup, colima before 0.10.0: fails with the version and brew upgrade colima" \
  '[ $rc -ne 0 ] && [[ $out == *"0.9.1"* ]] && [[ $out == *"brew upgrade colima"* ]]'
check "setup, colima before 0.10.0: no change" \
  '! called "colima start" && ! called "colima ssh" && ! called "launchctl bootstrap" && ! called "sudo tee"'
echo "colima: unknown version" >"$STATE/version"
run setup tok
check "setup, colima version not readable: fails with the output of colima version" \
  '[ $rc -ne 0 ] && [[ $out == *"colima: unknown version"* ]]'
check "setup, colima version not readable: no change" \
  '! called "colima start" && ! called "colima ssh" && ! called "launchctl bootstrap"'
# version_line <version>: an ok or do line of $out has the word version or <version>.
version_line() { grep -E '^(ok|do) ' <<<"$out" | grep -qiF -e version -e "$1"; }
# first_line: the first ok or do line of $out. The version check runs before step 1, the profile.
first_line() { grep -E '^(ok|do) ' <<<"$out" | head -1; }
echo "colima version v0.10.0" >"$STATE/version"
run setup tok
check "setup, colima 0.10.0: goes on, with no ok or do line for the version" \
  '[ $rc -eq 0 ] && called "colima version" && ! version_line 0.10.0 &&
   [ "$(first_line)" = "do  make and start the profile ci" ]'
echo "colima version 1.2.3" >"$STATE/version"
run setup
check "setup, colima 1.2.3: goes on, with no ok or do line for the version" \
  '[ $rc -eq 0 ] && ! version_line 1.2.3 && [ "$(first_line)" = "ok  the profile ci runs" ]'

# The tools of the CI job in the VM.
reset
run setup tok
check "setup, the VM has the tools: ok line and no apt call" \
  '[ $rc -eq 0 ] && grep -qx "ok  the VM has make, git, python3 and jq" <<<"$out" && ! called "apt-get"'
printf '%s\n' git jq >"$STATE/missing"
rm "$STATE/active/actions.runner.svc"
run setup
check "setup, tools missing: do line with the missing tools, then apt-get update and install of them only" \
  '[ $rc -eq 0 ] && grep -qx "do  install git jq in the VM" <<<"$out" &&
   in_order "sudo apt-get update" "sudo apt-get install -y git jq" && ! called "install -y make"'
check "setup, tools missing: the tools are installed before the runner service starts" \
  'in_order "sudo apt-get install -y" "sudo ./svc.sh start"'
run setup
check "setup, tools installed: a second run has no do line and no apt call" \
  '[ $rc -eq 0 ] && ! grep -q "^do" <<<"$out" && ! called "apt-get"'
reset
printf '%s\n' make python3 >"$STATE/missing"
touch "$STATE/aptfail"
run setup tok
check "setup, apt-get fails: exits non-zero, with no runner" \
  '[ $rc -ne 0 ] && called "sudo apt-get update" && ! called "config.sh --unattended"'
rm "$STATE/aptfail"
run setup tok
check "setup after a failed apt-get: does the step again" \
  '[ $rc -eq 0 ] && in_order "sudo apt-get update" "sudo apt-get install -y make python3" && called "config.sh --unattended"'

# colima ssh fails, and colima status passes.
reset
run setup tok
touch "$STATE/sshfail"
run remove rtok
check "remove, colima ssh fails: exits non-zero and does not delete the profile" \
  '[ $rc -ne 0 ] && ! called "colima delete"'
reset
touch "$STATE/running" "$STATE/sshfail"
run setup tok
check "setup with a token, colima ssh fails: says that colima ssh fails and does not load the LaunchDaemon" \
  '[ $rc -ne 0 ] && [[ $out == *"colima ssh --profile ci fails"* ]] && ! called "launchctl bootstrap"'

# colima ssh -- true passes, and each other colima ssh fails.
reset
run setup tok
touch "$STATE/sshflaky"
run remove rtok
check "remove, colima ssh fails after the check: exits non-zero and does not delete the profile" \
  '[ $rc -ne 0 ] && [[ $out == *"colima ssh --profile ci fails"* ]] && ! called "colima delete"'
run setup
check "setup with no token, colima ssh fails after the check: says that colima ssh fails" \
  '[ $rc -ne 0 ] && [[ $out == *"colima ssh --profile ci fails"* ]] && [[ $out != *"no runner"* ]]'
reset
touch "$STATE/running"
run setup tok
touch "$STATE/sshflaky"
run setup tok
check "setup with a token, colima ssh fails at the tools probe: says that colima ssh fails, with no ok line for the tools" \
  '[ $rc -ne 0 ] && [[ $out == *"colima ssh --profile ci fails"* ]] && [[ $out != *"ok  the VM has"* ]] &&
   [[ $out == *"ok  no LaunchAgent of an earlier setup"* ]]'

# installdependencies.sh fails one time.
reset
touch "$STATE/depsfail"
run setup tok
check "setup, installdependencies.sh fails: exits non-zero" '[ $rc -ne 0 ] && ! called "config.sh --unattended"'
run setup tok
check "setup after a failed installdependencies.sh: runs it again and registers" \
  '[ $rc -eq 0 ] && called "sudo ./bin/installdependencies.sh" && called "config.sh --unattended"'

# The real download body, with the stub curl.
reset
touch "$STATE/realdl"
RUNNER_SHA256=$tarball_sha run setup tok
check "setup, download: the right SHA-256 extracts the runner and registers it" \
  '[ $rc -eq 0 ] && [ -x "$STATE/vm/opt/actions-runner/config.sh" ] && [ ! -e "$STATE/vm/opt/actions-runner/runner.tar.gz" ] &&
   called "config.sh --unattended"'
reset
touch "$STATE/realdl"
RUNNER_SHA256=0000000000000000000000000000000000000000000000000000000000000000 run setup tok
check "setup, download: a wrong SHA-256 exits non-zero, with no extract and no registration" \
  '[ $rc -ne 0 ] && [ ! -e "$STATE/vm/opt/actions-runner/config.sh" ] && ! called "config.sh --unattended"'

[ $fails -eq 0 ] && echo "all passed" || { echo "$fails failed"; exit 1; }
