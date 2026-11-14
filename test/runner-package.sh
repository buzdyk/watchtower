#!/bin/bash
# Checks scripts/runner-package (WT-794): the package of the contract of the checkout, with the files that watchtower
# install needs, and no other package in the directory.
set -u
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
fails=0
check() {
  if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi
}

contract=$(cd packages/runner && node_modules/.bin/tsx -e 'import("@watchtower/contract/version").then((m) => console.log(m.CONTRACT_VERSION))')
old=$(printf '0%.0s' $(seq 64))
mkdir -p "$tmp/out"
echo old >"$tmp/out/$old.tgz"
out=$(scripts/runner-package "$tmp/out" 2>&1); rc=$?
check "the pack writes <contract>.tgz, with the contract of the checkout" '[ $rc -eq 0 ] && [ "$out" = "runner-package: $tmp/out/$contract.tgz" ] && [ -f "$tmp/out/$contract.tgz" ]'
check "the pack removes the package of another contract, and leaves no temp file" '[ "$(ls -A "$tmp/out")" = "$contract.tgz" ]'
mkdir "$tmp/x"
tar -xzf "$tmp/out/$contract.tgz" -C "$tmp/x"
check "the package has the file CONTRACT" '[ "$(cat "$tmp/x/CONTRACT")" = "$contract" ]'
for f in package.json pnpm-lock.yaml pnpm-workspace.yaml bin/watchtower scripts/supervisor-loop packages/runner/package.json \
  packages/runner/src/cli.ts packages/runner/bin/prune packages/contract/package.json packages/contract/src/version.ts; do
  check "the package has $f" '[ -f "$tmp/x/$f" ]'
done
check "the bin of the package is the bin of the runner" 'cmp -s packages/runner/bin/watchtower "$tmp/x/bin/watchtower" && [ -x "$tmp/x/bin/watchtower" ]'
check "the package has no test and no other package of the repo" \
  '[ -z "$(find "$tmp/x" -name "*.test.ts")" ] && [ ! -e "$tmp/x/packages/api" ] && [ ! -e "$tmp/x/packages/web" ] && [ ! -e "$tmp/x/node_modules" ]'
check "the runner of the package has tsx as a dependency, as watchtower install runs pnpm install --prod" \
  'node -e "process.exit(require(\"$tmp/x/packages/runner/package.json\").dependencies.tsx ? 0 : 1)"'

# The package installs and runs as watchtower install does it: pnpm install --prod of the runner, offline, from the
# pnpm store of the checkout. CI fills that store with its pnpm install before pnpm test. Then tsx src/cli.ts of the
# package prints its usage.
store=$(pnpm store path 2>/dev/null)
if [ -n "$store" ] && [ -d "$store" ]; then
  out=$(cd "$tmp/x" && CI=1 pnpm install --frozen-lockfile --prod --offline --store-dir "$store" \
    --filter "@watchtower/runner..." 2>&1); rc=$?
  check "the package installs offline with pnpm install --frozen-lockfile --prod" '[ $rc -eq 0 ]'
  [ $rc -eq 0 ] || echo "$out"
  out=$(cd "$tmp/x/packages/runner" && timeout 60 node_modules/.bin/tsx src/cli.ts 2>&1)
  check "tsx src/cli.ts of the installed package loads, and prints its usage" '[[ $out == *"cli serve"* ]]'
  [[ $out == *"cli serve"* ]] || echo "$out"
else
  echo "skip the install of the package: no pnpm store at '$store'. Run pnpm install first."
fi

# A failed tar: the stub tar writes a part of the package, then exits 1.
mkdir -p "$tmp/tarbin" "$tmp/out2"
printf '#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = -czf ] && echo part >"$2"; shift; done\nexit 1\n' >"$tmp/tarbin/tar"
chmod +x "$tmp/tarbin/tar"
out=$(PATH="$tmp/tarbin:$PATH" scripts/runner-package "$tmp/out2" 2>&1); rc=$?
check "a failed tar exits non-zero and leaves no temp file and no package" '[ $rc -ne 0 ] && [ -z "$(ls -A "$tmp/out2")" ]'

[ $fails -eq 0 ] && echo "all passed" || { echo "$fails failed"; exit 1; }
