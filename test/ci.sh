#!/bin/bash
# Checks the runs-on expression of the job watchtower in .github/workflows/ci.yml for each value
# of the repo variable CI_RUNNER. node evaluates the expression: && and || of a GitHub expression
# give the same value as in JavaScript for strings and arrays, format() replaces {0} with its argument
# and fromJSON() parses its argument. An array of labels prints as JSON.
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
    const fromJSON = (s) => JSON.parse(s);
    const ci = (s) => String(s).toLowerCase();
    const expr = m[1].replace(/vars\.CI_RUNNER\s*==\s*('\''[^'\'']*'\'')/g, "ci(vars.CI_RUNNER) === ci($1)");
    const runner = Function("vars", "github", "format", "fromJSON", "ci", "return (" + expr + ")")(vars, github, format, fromJSON, ci);
    console.log(typeof runner === "string" ? runner : JSON.stringify(runner));
  ' -- "$@"
}

runs_on='runs-on=4242/runner=2cpu-linux-x64/image=ubuntu24-full-x64'
self_hosted='["self-hosted","linux","arm64"]'

check "one runs-on line in the workflow" '[ "$(grep -c "^ *runs-on:" .github/workflows/ci.yml)" = 1 ]'
check "CI_RUNNER not set: ubuntu-latest" '[ "$(runner_for)" = ubuntu-latest ]'
check "CI_RUNNER empty: ubuntu-latest" '[ "$(runner_for "")" = ubuntu-latest ]'
check "CI_RUNNER=github: ubuntu-latest" '[ "$(runner_for github)" = ubuntu-latest ]'
check "CI_RUNNER=runsOn: ubuntu-latest" '[ "$(runner_for runsOn)" = ubuntu-latest ]'
check "CI_RUNNER=runs-on: the RunsOn label" '[ "$(runner_for runs-on)" = "$runs_on" ]'
check "CI_RUNNER=RUNS-ON: the RunsOn label" '[ "$(runner_for RUNS-ON)" = "$runs_on" ]'
check "CI_RUNNER=self-hosted: the self-hosted labels" '[ "$(runner_for self-hosted)" = "$self_hosted" ]'
check "CI_RUNNER=Self-Hosted: the self-hosted labels" '[ "$(runner_for Self-Hosted)" = "$self_hosted" ]'
check "CI_RUNNER=selfhosted: ubuntu-latest" '[ "$(runner_for selfhosted)" = ubuntu-latest ]'
check "the job ends after 30 minutes" '[ "$(grep -c "^ *timeout-minutes:" .github/workflows/ci.yml)" = 1 ] && grep -qx "    timeout-minutes: 30" .github/workflows/ci.yml'
# The version of the image is free to change (WT-494): only the service and its image stay.
check "the Postgres service stays" 'grep -qx "      postgres:" .github/workflows/ci.yml && grep -qE "^        image: postgres:[^ ]+$" .github/workflows/ci.yml'

# The prose-lint step: from its "- name:" line to the next step.
prose_step=$(awk '/^      - name: Prose lint$/ { on = 1; print; next } on && /^      - / { exit } on' .github/workflows/ci.yml)
check "one prose-lint step in the workflow" '[ "$(grep -c "^      - name: Prose lint$" .github/workflows/ci.yml)" = 1 ]'
check "the prose-lint step runs on a PR only" "grep -qx \"        if: github.event_name == 'pull_request'\" <<<\"\$prose_step\""
check "the prose-lint step lints the changed files with GitHub annotations" \
  'grep -q "git diff --name-only --diff-filter=d \"\$BASE_SHA\" HEAD" <<<"$prose_step" && grep -q "scripts/prose-lint --github " <<<"$prose_step"'
check "the prose-lint step cannot fail the job" 'grep -qx "        continue-on-error: true" <<<"$prose_step"'
check "the prose-lint step keeps its exit code in the log: no || true" '! grep -q "|| *true" <<<"$prose_step"'

[ "$fails" = 0 ] || { echo "$fails failed"; exit 1; }
