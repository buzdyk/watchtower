#!/bin/bash
# Checks scripts/runner-package (WT-794): the package of the contract of the checkout, with the files that watchtower
# install needs, the digest of its files, and no other package in the directory.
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
echo old >"$tmp/out/$old.watchtower"
out=$(scripts/runner-package "$tmp/out" 2>&1); rc=$?
pkg=$(ls "$tmp/out" | grep '\.tgz$')
digest=${pkg#"$contract".}
digest=${digest%.tgz}
check "the pack writes <contract>.<digest>.tgz, with the contract of the checkout" \
  '[ $rc -eq 0 ] && [ "$out" = "runner-package: $tmp/out/$contract.$digest.tgz" ] && [ -f "$tmp/out/$contract.$digest.tgz" ] && [[ $digest =~ ^[0-9a-f]{64}$ ]]'
check "the pack removes the package and the bin of another contract, and leaves no temp file" \
  '[ "$(ls -A "$tmp/out" | grep -vx .lock | tr "\n" " ")" = "$contract.$digest.tgz $contract.$digest.watchtower " ]'
check "the pack writes <contract>.<digest>.watchtower next to the package: the bin of the runner, mode 0755" \
  'cmp -s packages/runner/bin/watchtower "$tmp/out/$contract.$digest.watchtower" && [ "$(stat -c %a "$tmp/out/$contract.$digest.watchtower")" = 755 ]'
mkdir "$tmp/x"
tar -xzf "$tmp/out/$contract.$digest.tgz" -C "$tmp/x"
check "the package has the file CONTRACT" '[ "$(cat "$tmp/x/CONTRACT")" = "$contract" ]'
check "the package has the file DIGEST, with the digest of its file name" '[ "$(cat "$tmp/x/DIGEST")" = "$digest" ]'
for f in package.json pnpm-lock.yaml pnpm-workspace.yaml bin/watchtower scripts/supervisor-loop packages/runner/package.json \
  packages/runner/src/cli.ts packages/runner/bin/prune packages/contract/package.json packages/contract/src/version.ts; do
  check "the package has $f" '[ -f "$tmp/x/$f" ]'
done
check "the bin of the package is the bin of the runner" 'cmp -s packages/runner/bin/watchtower "$tmp/x/bin/watchtower" && [ -x "$tmp/x/bin/watchtower" ]'
check "the bin next to the package is the bin of the package" 'cmp -s "$tmp/x/bin/watchtower" "$tmp/out/$contract.$digest.watchtower"'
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

# The digest of the package: the same files give the same digest, also with other mtimes. A change of a file or of a
# mode gives another digest, also with the same contract. The pack runs in a copy of the files that it packs: a change
# of the copy does not change the checkout. node_modules of the copy are links to the checkout.
root=$tmp/root
mkdir -p "$root/scripts" "$root/packages/runner" "$root/packages/contract"
cp package.json pnpm-lock.yaml pnpm-workspace.yaml "$root/"
cp -R patches "$root/"
cp scripts/runner-package scripts/supervisor-loop "$root/scripts/"
cp -R packages/runner/package.json packages/runner/tsconfig.json packages/runner/src packages/runner/bin "$root/packages/runner/"
cp -R packages/contract/package.json packages/contract/src "$root/packages/contract/"
ln -s "$PWD/packages/runner/node_modules" "$root/packages/runner/node_modules"
ln -s "$PWD/packages/contract/node_modules" "$root/packages/contract/node_modules"
digest_of() { cat "$1/$contract".*.tgz | tar -xzOf - ./DIGEST; }
"$root/scripts/runner-package" "$tmp/d1" >/dev/null 2>&1
find "$root/packages/runner/src" -type f -exec touch -d "2001-01-01" {} +
"$root/scripts/runner-package" "$tmp/d2" >/dev/null 2>&1
"$root/scripts/runner-package" "$tmp/d2" >/dev/null 2>&1
check "two packs of the same files give the same digest, also with other mtimes" \
  '[ -n "$(digest_of "$tmp/d1")" ] && [ "$(digest_of "$tmp/d1")" = "$(digest_of "$tmp/d2")" ] && [ "$(digest_of "$tmp/d1")" = "$digest" ] && [ "$(ls "$tmp/d2" | wc -l)" -eq 2 ]'
echo "// a change" >>"$root/packages/runner/src/cli.ts"
"$root/scripts/runner-package" "$tmp/d3" >/dev/null 2>&1
check "a change of a file gives another digest, with the same contract" \
  '[ -f "$tmp/d3/$contract.$(digest_of "$tmp/d3").tgz" ] && [ "$(digest_of "$tmp/d3")" != "$digest" ]'
chmod +x "$root/packages/runner/src/cli.ts"
"$root/scripts/runner-package" "$tmp/d4" >/dev/null 2>&1
check "a change of a mode gives another digest" '[ -n "$(digest_of "$tmp/d4")" ] && [ "$(digest_of "$tmp/d4")" != "$(digest_of "$tmp/d3")" ]'
"$root/scripts/runner-package" "$tmp/d3" >/dev/null 2>&1
d4=$(digest_of "$tmp/d4")
check "the pack of a new digest removes the package and the bin of the old digest" \
  '[ "$(ls "$tmp/d3" | tr "\n" " ")" = "$contract.$d4.tgz $contract.$d4.watchtower " ]'

# A failed tar: the stub tar writes a part of the package, then exits 1.
mkdir -p "$tmp/tarbin" "$tmp/out2"
printf '#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = -czf ] && echo part >"$2"; shift; done\nexit 1\n' >"$tmp/tarbin/tar"
chmod +x "$tmp/tarbin/tar"
out=$(PATH="$tmp/tarbin:$PATH" scripts/runner-package "$tmp/out2" 2>&1); rc=$?
check "a failed tar exits non-zero and leaves no temp file and no package" '[ $rc -ne 0 ] && [ -z "$(ls -A "$tmp/out2" | grep -vx .lock)" ]'

# One pack at a time: a pack waits for the lock of another pack before it reads the files. A holder of the lock stands
# in for the other pack, until $tmp/hold goes.
mkdir -p "$tmp/out3"
touch "$tmp/hold"
flock "$tmp/out3/.lock" sh -c 'while [ -f "$0" ]; do sleep 0.1; done' "$tmp/hold" &
holder=$!
for _ in $(seq 50); do flock -n "$tmp/out3/.lock" true 2>/dev/null || break; sleep 0.1; done
out=$(RUNNER_PACKAGE_WAIT=1 scripts/runner-package "$tmp/out3" 2>&1); rc=$?
check "a pack fails when another pack holds the lock for the wait, and writes no package" \
  '[ $rc -ne 0 ] && [[ $out == *"another pack runs"* ]] && [ -z "$(ls "$tmp/out3")" ]'
scripts/runner-package "$tmp/out3" >"$tmp/pack3.out" 2>&1 &
pack=$!
sleep 3
check "a pack waits for the lock of another pack, and writes no package before" '[ -z "$(ls "$tmp/out3")" ] && kill -0 $pack 2>/dev/null'
rm -f "$tmp/hold"
wait "$holder"
wait "$pack"; rc=$?
check "a pack writes its package after the other pack ends" '[ $rc -eq 0 ] && [ -f "$tmp/out3/$contract.$digest.tgz" ]'

[ $fails -eq 0 ] && echo "all passed" || { echo "$fails failed"; exit 1; }
