#!/bin/sh
# The install of the feature watchtower-runner: the bin watchtower on PATH. The runner package itself comes from the
# api at the first start (watchtower start), as the build of the image cannot reach the api.
# scripts/project-devcontainer of the Watch Tower repo copies the bin here from packages/runner/bin/watchtower.
set -eu
here=$(dirname "$0")
[ -f "$here/watchtower" ] || { echo "watchtower-runner: no bin watchtower in the feature: run scripts/project-devcontainer again." >&2; exit 1; }
# curl reads the api, tar unpacks the package and setsid detaches the runner and the supervisor.
missing=
for tool in curl tar setsid; do command -v "$tool" >/dev/null 2>&1 || missing=1; done
if [ -n "$missing" ]; then
  apt-get update -qq
  apt-get install -y -qq --no-install-recommends curl tar util-linux ca-certificates
  rm -rf /var/lib/apt/lists/*
fi
install -m 0755 "$here/watchtower" /usr/local/bin/watchtower
