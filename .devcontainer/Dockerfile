FROM mcr.microsoft.com/devcontainers/base:bookworm

# sshd for the ssh access of a Rex client (ssh-start.sh starts it as the dev user on port 2222).
# /run/sshd is the privilege separation directory that sshd checks at start.
RUN apt-get update -qq \
  && apt-get install -y -qq --no-install-recommends openssh-server \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /run/sshd

# Rex, the binary only, into /usr/local/bin. There is no systemd here, so there is no
# `rex server install`: ssh-start.sh runs `rex server start`.
RUN curl -fsSL https://pkgs.superlogical.com/rex/install.sh | sh -s -- --tarball

# A shell over ssh does not get the env of the container (containerEnv, the --env-file keys,
# PATH). ssh-start.sh writes it to ~/.container-env; the shells of an ssh session read it.
# bash.bashrc returns early for a non-interactive shell, so the line goes at the top.
RUN line='[ -n "${SSH_CONNECTION:-}" ] && [ -r "$HOME/.container-env" ] && . "$HOME/.container-env"' \
  && sed -i "1i $line" /etc/bash.bashrc \
  && printf '%s\n' "$line" >> /etc/zsh/zshenv
