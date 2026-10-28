#!/bin/bash
# Checks the docker-in-docker options in .devcontainer/devcontainer.json.
set -u
cd "$(dirname "$0")/.."
fails=0

check() {
  if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi
}

# devcontainer.json is JSONC: drop the comment lines before the parse.
pool=$(node -e '
  const fs = require("fs");
  const text = fs.readFileSync(".devcontainer/devcontainer.json", "utf8")
    .split("\n").filter((l) => !/^\s*\/\//.test(l)).join("\n");
  const dind = JSON.parse(text).features["ghcr.io/devcontainers/features/docker-in-docker:2"];
  process.stdout.write(dind.dockerDefaultAddressPool ?? "");
')
check "the devcontainer.json parses" '[ $? -eq 0 ]'
check "the daemon gets the 10.200.0.0/16 pool in /24 subnets" '[ "$pool" = "base=10.200.0.0/16,size=24" ]'

# Version 2.17.0 of the docker-in-docker feature has the dockerDefaultAddressPool option. The lock
# must not go below it.
version=$(node -e '
  const lock = require("./.devcontainer/devcontainer-lock.json");
  process.stdout.write(lock.features["ghcr.io/devcontainers/features/docker-in-docker:2"].version);
')
check "the locked feature version has the dockerDefaultAddressPool option" \
  '[ "$(printf "2.17.0\n%s\n" "$version" | sort -V | head -1)" = "2.17.0" ]'

[ $fails -eq 0 ] && echo "all passed" || { echo "$fails failed"; exit 1; }
