# scripts/ci-runner/lib.sh: the names and the functions that setup and remove share.
# Each name is a default. The env can set it.

PROFILE=${PROFILE:-ci}
REPO_URL=${REPO_URL:-https://github.com/buzdyk/watchtower}
RUNNER_DIR=${RUNNER_DIR:-/opt/actions-runner}
DAEMON_LABEL=${DAEMON_LABEL:-com.buzdyk.watchtower.colima-$PROFILE}
DAEMON_PLIST=${DAEMON_PLIST:-/Library/LaunchDaemons/$DAEMON_LABEL.plist}
# The LaunchAgent of earlier versions of setup: setup and remove delete it.
OLD_AGENT_PLIST=$HOME/Library/LaunchAgents/$DAEMON_LABEL.plist

say() { printf '%-3s %s\n' "$1" "$2"; }
die() { echo "error: $*" >&2; exit 1; }

need_colima() {
  command -v colima >/dev/null 2>&1 || die "colima is not on PATH. Install it: brew install colima"
}

# profile_state prints "running", "stopped" (the profile exists and does not run) or "absent".
# colima list --json prints one JSON object for each profile, for example {"name":"ci",...}.
profile_state() {
  local list
  if colima status --profile "$PROFILE" >/dev/null 2>&1; then
    echo running
    return
  fi
  list=$(colima list --json) || die "colima list fails"
  case $list in
  *"\"name\":\"$PROFILE\""*) echo stopped ;;
  *) echo absent ;;
  esac
}

# vm runs a command in the VM. colima ssh quotes each argument for the shell of the VM.
# colima ssh changes to the current dir of the Mac in the VM, and fails when that dir is not in
# the VM. The VM has no mounts, so run it from /.
vm() { (cd / && colima ssh --profile "$PROFILE" -- "$@"); }

# need_vm stops the script when colima ssh fails.
need_vm() { vm true || die "colima ssh --profile $PROFILE fails"; }

# vm_has <path> returns 0 when the file is in the VM and 1 when it is not. It stops the script
# when colima ssh fails: "vm test -f" reads a failed colima ssh as "the file is absent".
vm_has() {
  local r
  r=$(vm sh -c 'if [ -f "$1" ]; then echo yes; else echo no; fi' _ "$1") || r=
  case $r in
  yes) return 0 ;;
  no) return 1 ;;
  *) die "colima ssh --profile $PROFILE fails" ;;
  esac
}

# vm_has_registration returns 0 when the VM has a local registration of the runner: the file
# .runner or .runner_migrated in $RUNNER_DIR. config.sh reads each of the two as a registration.
vm_has_registration() { vm_has "$RUNNER_DIR/.runner" || vm_has "$RUNNER_DIR/.runner_migrated"; }

# in_runner runs a command in the VM, in $RUNNER_DIR: svc.sh needs it as the current dir.
in_runner() { vm bash -c 'cd "$0" && exec "$@"' "$RUNNER_DIR" "$@"; }

# write_vm_file <path> <content> writes a root file in the VM when its content is different.
# It sets changed=1 when it writes.
write_vm_file() {
  local result
  result=$(vm sudo bash -c 't=$(mktemp); printf "%s\n" "$2" >"$t"
    if cmp -s "$t" "$1"; then rm -f "$t"; echo same; else install -m 644 "$t" "$1"; rm -f "$t"; echo new; fi' \
    _ "$1" "$2")
  if [ "$result" = same ]; then
    say ok "$1 is up to date"
  else
    say do "write $1"
    changed=1
  fi
}
