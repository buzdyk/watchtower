#!/usr/bin/env bash
# Checks that a failed step of check.sh gives its command and its exit code on stderr, and that check.sh exits with that
# code. A stub quint first on PATH fails the step that FAIL names with the exit code CODE, so no real quint runs.
set -euo pipefail
# The test checks check.sh as a person runs it, also in a run of the runner.
unset WATCHTOWER_RUN
cd "$(dirname "$0")"
# The test checks check.sh with no ONLY.
unset ONLY

stub=$(mktemp -d)
trap 'rm -rf "$stub"' EXIT
cat >"$stub/quint" <<'STUB'
#!/usr/bin/env bash
if [[ $1 == "$FAIL" ]]; then
  echo "stub quint $1: the trace"
  exit "$CODE"
fi
[[ $1 == run ]] && echo "[ok] stub"
exit 0
STUB
chmod +x "$stub/quint"

# expect <mode> <step> <code> <stderr line>: check.sh <mode> with a failed <step> exits with <code> and its stderr has
# <stderr line>.
expect() {
  local rc=0
  FAIL=$2 CODE=$3 PATH="$stub:$PATH" bash check.sh "$1" >"$stub/out" 2>"$stub/err" || rc=$?
  if (( rc != $3 )); then
    echo "check.sh $1 with a failed quint $2 exited with $rc, not $3" >&2
    cat "$stub/out" "$stub/err" >&2
    exit 1
  fi
  if ! grep -qxF "$4" "$stub/err"; then
    echo "check.sh $1 with a failed quint $2 did not give: $4" >&2
    cat "$stub/err" >&2
    exit 1
  fi
}

expect typecheck typecheck 1 'check.sh: quint typecheck "$file" failed with exit code 1'
expect test typecheck 137 'check.sh: quint typecheck "$file" failed with exit code 137'
expect test test 1 'check.sh: quint test "$file" --main "$main" failed with exit code 1'
expect verify verify 2 \
  'check.sh: quint verify "$file" --main "$main" --step "$step" --invariant inv --max-steps "$STEPS" failed with exit code 2'
expect test run 1 \
  'check.sh: quint run "$file" --main "$main" --step "$step" --invariant inv --max-samples "$SAMPLES" --max-steps "$steps" > "$run_out" 2>&1 failed with exit code 1'
# The output of a failed quint run stays: it has the trace.
if ! grep -qxF "stub quint run: the trace" "$stub/out"; then
  echo "check.sh test with a failed quint run did not give the output of the run" >&2
  cat "$stub/out" >&2
  exit 1
fi
echo "ok: a failed step of check.sh gives its command and its exit code"
