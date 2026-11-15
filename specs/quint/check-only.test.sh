#!/usr/bin/env bash
# Checks that check.sh with ONLY checks the files that it names and each file that imports one of them, and no other file,
# and that a name that is not a file of SPECS fails with the names. A stub quint and a stub node first on PATH write their
# arguments, so no real quint and no process map export runs.
set -euo pipefail
cd "$(dirname "$0")"

stub=$(mktemp -d)
trap 'rm -rf "$stub"' EXIT
cat >"$stub/quint" <<'STUB'
#!/usr/bin/env bash
echo "quint $*"
[[ $1 == run ]] && echo "[ok] stub"
exit 0
STUB
printf '#!/usr/bin/env bash\necho "node $*"\n' >"$stub/node"
chmod +x "$stub/quint" "$stub/node"

# checked <only>: the files that check.sh test with ONLY=<only> runs quint test on, sorted, on one line.
checked() {
  ONLY=$1 PATH="$stub:$PATH" bash check.sh test | sed -nE 's/^quint test ([^ ]+) .*/\1/p' | sort -u | xargs
}

# pr.qnt: extractions.qnt imports pr, and process_map.qnt imports pr. process.qnt imports only base.
got=$(checked pr.qnt)
want="extractions.qnt pr.qnt process_map.qnt"
if [[ $got != "$want" ]]; then
  echo "check.sh test with ONLY=pr.qnt checked: $got, not: $want" >&2
  exit 1
fi
# ask_resume.qnt: issue.qnt and runner.qnt import it, and process_map.qnt imports issue: an import through another file.
got=$(checked ask_resume.qnt)
want="ask_resume.qnt issue.qnt process_map.qnt runner.qnt"
if [[ $got != "$want" ]]; then
  echo "check.sh test with ONLY=ask_resume.qnt checked: $got, not: $want" >&2
  exit 1
fi
# base.qnt: each spec imports it.
got=$(checked base.qnt)
want=$(sed -nE 's/^  ([a-z_]+\.qnt):.*/\1/p' check.sh | sort -u | xargs)
if [[ $got != "$want" ]]; then
  echo "check.sh test with ONLY=base.qnt checked: $got, not: $want" >&2
  exit 1
fi
# The process map export runs only when process_map.qnt is in the set.
if ! ONLY=pr.qnt PATH="$stub:$PATH" bash check.sh test | grep -qxF "node export-process-map.mjs --check"; then
  echo "check.sh test with ONLY=pr.qnt did not run the process map export" >&2
  exit 1
fi
if ONLY=implementation.qnt PATH="$stub:$PATH" bash check.sh test | grep -qF "node export-process-map.mjs"; then
  echo "check.sh test with ONLY=implementation.qnt ran the process map export" >&2
  exit 1
fi

# A name that is not a file of SPECS fails with exit code 2 and the names.
rc=0
ONLY=pr.qnt,nope.qnt PATH="$stub:$PATH" bash check.sh test >"$stub/out" 2>"$stub/err" || rc=$?
if (( rc != 2 )) || ! grep -qF "check.sh: ONLY names nope.qnt, which is not a file of SPECS: $want" "$stub/err"; then
  echo "check.sh test with ONLY=pr.qnt,nope.qnt exited with $rc and did not give the names of SPECS:" >&2
  cat "$stub/out" "$stub/err" >&2
  exit 1
fi
if grep -q '^quint ' "$stub/out"; then
  echo "check.sh test with an unknown name in ONLY ran quint" >&2
  exit 1
fi
# The other tests of check.sh run in the same chain of package.json, so they pass with an ONLY of the caller.
for test in check-steps.test.sh check-fail.test.sh; do
  if ! ONLY=pr.qnt bash "$test" >"$stub/out" 2>&1; then
    echo "$test with ONLY=pr.qnt failed:" >&2
    cat "$stub/out" >&2
    exit 1
  fi
done
echo "ok: check.sh with ONLY checks the files that it names and the files that import them"
