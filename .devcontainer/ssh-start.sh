#!/usr/bin/env bash
# Runs on every container start, as the dev user (post-start.sh runs it). Starts sshd on port 2222
# for a Rex client, then the Rex server. devcontainer.json publishes 2222 on host loopback only.
# The host key and authorized_keys are in .devcontainer/ssh/ (git-ignored), so they stay after a
# rebuild.
set -euo pipefail

cd "$(dirname "$0")/.."

keys="$PWD/.devcontainer/ssh"
run=/tmp/sshd
mkdir -p "$keys" "$run"
chmod 700 "$run"
touch "$keys/authorized_keys"
if [ ! -f "$keys/ssh_host_ed25519_key" ]; then
  ssh-keygen -q -t ed25519 -N '' -C devcontainer-host -f "$keys/ssh_host_ed25519_key"
fi
# sshd refuses a private key that others can read, and a bind mount of macOS drops file modes.
install -m 600 "$keys/ssh_host_ed25519_key" "$run/ssh_host_ed25519_key"

# A shell over ssh does not get the env of the container. Write it to ~/.container-env;
# /etc/bash.bashrc and /etc/zsh/zshenv read it in an ssh session (Dockerfile). The values that
# belong to this one process or to the VS Code session stay out.
envfile="$HOME/.container-env"
(
  umask 077
  tmp=$(mktemp "$envfile.XXXXXX")
  while IFS= read -r -d '' kv; do
    name=${kv%%=*}
    [[ $name =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || continue
    case $name in
      _ | PWD | OLDPWD | SHLVL | HOME | USER | LOGNAME | SHELL | TERM | HOSTNAME | SSH_* | \
        VSCODE_* | REMOTE_CONTAINERS_* | BROWSER | GIT_ASKPASS | DISPLAY | WAYLAND_DISPLAY) continue ;;
    esac
    printf 'export %s=%q\n' "$name" "${kv#*=}"
  done < <(env -0) >"$tmp"
  # An ssh login starts in $HOME. An interactive shell that starts there goes to the checkout.
  # A command over ssh and a shell that starts in another directory stay where they are.
  printf '%s\n' "case \$- in *i*) [ \"\$PWD\" = \"\$HOME\" ] && cd $(printf %q "$PWD") ;; esac" >>"$tmp"
  chmod 600 "$tmp"
  mv "$tmp" "$envfile"
)

# No process survives a container restart: a pid in the pid file is from an earlier start.
# Stop the sshd of this container only when the pid is an sshd.
if [ -f /tmp/sshd.pid ]; then
  pid=$(cat /tmp/sshd.pid)
  if [ "$(cat "/proc/$pid/comm" 2>/dev/null)" = sshd ]; then
    kill "$pid" || true
    for _ in $(seq 1 50); do [ -e "/proc/$pid" ] || break; sleep 0.1; done
  fi
  rm -f /tmp/sshd.pid
fi

cat >"$run/sshd_config" <<EOF
Port 2222
ListenAddress 0.0.0.0
HostKey $run/ssh_host_ed25519_key
AuthorizedKeysFile $keys/authorized_keys
AllowUsers $(id -un)
UsePAM no
StrictModes no
PasswordAuthentication no
KbdInteractiveAuthentication no
PubkeyAuthentication yes
PermitRootLogin no
PidFile /tmp/sshd.pid
Subsystem sftp /usr/lib/openssh/sftp-server
EOF

/usr/sbin/sshd -f "$run/sshd_config"
echo "sshd listens on port 2222."

rex server start
