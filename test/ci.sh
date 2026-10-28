#!/bin/bash
# Checks the runs-on expression of the job watchtower in .github/workflows/ci.yml for each value
# of the repo variable CI_RUNNER. node evaluates the expression: && and || of a GitHub expression
# give the same value as in JavaScript for strings, and format() replaces {0} with its argument.
set -u
cd "$(dirname "$0")/.."
fails=0

check() {
  if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi
}

# runner_for prints the runner of the job when CI_RUNNER has the value $1 (no argument: not set).
# GitHub gives an empty string for a variable that is not set, and compares strings ignoring case.
runner_for() {
  node -e '
    const src = require("fs").readFileSync(".github/workflows/ci.yml", "utf8");
    const line = src.split("\n").find((l) => /^    runs-on: /.test(l));
    const m = line && line.match(/^    runs-on: \$\{\{(.*)\}\}$/);
    if (!m) { console.log(line ? line.replace(/^    runs-on: /, "") : "none"); process.exit(); }
    const vars = { CI_RUNNER: process.argv[1] ?? "" };
    const github = { run_id: "4242" };
    const format = (f, ...a) => f.replace(/\{(\d+)\}/g, (_, i) => String(a[i]));
    const ci = (s) => String(s).toLowerCase();
    const expr = m[1].replace(/vars\.CI_RUNNER\s*==\s*('\''[^'\'']*'\'')/g, "ci(vars.CI_RUNNER) === ci($1)");
    console.log(Function("vars", "github", "format", "ci", "return (" + expr + ")")(vars, github, format, ci));
  ' -- "$@"
}

runs_on='runs-on=4242/runner=2cpu-linux-x64/image=ubuntu24-full-x64'

check "one runs-on line in the workflow" '[ "$(grep -c "^ *runs-on:" .github/workflows/ci.yml)" = 1 ]'
check "CI_RUNNER not set: ubuntu-latest" '[ "$(runner_for)" = ubuntu-latest ]'
check "CI_RUNNER empty: ubuntu-latest" '[ "$(runner_for "")" = ubuntu-latest ]'
check "CI_RUNNER=github: ubuntu-latest" '[ "$(runner_for github)" = ubuntu-latest ]'
check "CI_RUNNER=runsOn: ubuntu-latest" '[ "$(runner_for runsOn)" = ubuntu-latest ]'
check "CI_RUNNER=runs-on: the RunsOn label" '[ "$(runner_for runs-on)" = "$runs_on" ]'
check "CI_RUNNER=RUNS-ON: the RunsOn label" '[ "$(runner_for RUNS-ON)" = "$runs_on" ]'
# The version of the image is free to change (WT-494): only the service and its image stay.
check "the Postgres service stays" 'grep -qx "      postgres:" .github/workflows/ci.yml && grep -qE "^        image: postgres:[^ ]+$" .github/workflows/ci.yml'

[ "$fails" = 0 ] || { echo "$fails failed"; exit 1; }
