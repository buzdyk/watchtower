#!/bin/bash
# Checks the cap of the vitest workers (vitest.shared.ts) in each package with a vitest config.
# vitest resolves the config of the package: VITEST_MAX_WORKERS unset or empty gives 2, a positive
# integer gives that number, and another value stops the resolve with an error.
set -u
cd "$(dirname "$0")/.."
fails=0

check() {
  if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi
}

# resolve DIR [VALUE] prints the maxWorkers of the resolved config of DIR, with VITEST_MAX_WORKERS
# set to VALUE (no VALUE: not set). It exits nonzero when the resolve fails, and prints no error.
resolve() {
  resolve_err "$@" 2>/dev/null
}

# resolve_err is resolve with the error of the resolve on stderr.
resolve_err() {
  local dir=$1
  shift
  (
    cd "$dir" || exit 1
    if [ $# = 0 ]; then unset VITEST_MAX_WORKERS; else export VITEST_MAX_WORKERS=$1; fi
    node --input-type=module -e '
      const { resolveConfig } = await import("vitest/node");
      const r = await resolveConfig({ run: true });
      console.log(r.test.maxWorkers);
    '
  )
}

for dir in packages/*/; do
  dir=${dir%/}
  config=$(ls "$dir"/vitest.config.ts "$dir"/vite.config.ts 2>/dev/null | head -n 1)
  if [ -z "$config" ]; then
    check "$dir: has no vitest test script" \
      '! node -e "process.exit(/\bvitest\b/.test(require(\"./$dir/package.json\").scripts?.test ?? \"\") ? 0 : 1)"'
    continue
  fi
  check "$dir: VITEST_MAX_WORKERS not set: 2 workers" '[ "$(resolve "$dir")" = 2 ]'
  check "$dir: VITEST_MAX_WORKERS empty: 2 workers" '[ "$(resolve "$dir" "")" = 2 ]'
  check "$dir: VITEST_MAX_WORKERS=3: 3 workers" '[ "$(resolve "$dir" 3)" = 3 ]'
done

# vitest with maxWorkers 0 runs no test and exits 0. The shared config stops it first.
# The error names the variable and its value.
for value in 0 abc; do
  check "VITEST_MAX_WORKERS=$value: the resolve fails with an error that names it" \
    'err=$(resolve_err packages/contract "$value" 2>&1 >/dev/null); rc=$?; [ "$rc" != 0 ] && grep -qF "VITEST_MAX_WORKERS must be a positive integer, not \"$value\"" <<<"$err"'
done

[ "$fails" = 0 ] || { echo "$fails failed"; exit 1; }
