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
  'grep -qF "git diff -z --name-only --diff-filter=d \"\$BASE_SHA\" HEAD" <<<"$prose_step" && grep -q "scripts/prose-lint --github " <<<"$prose_step"'
check "the prose-lint step annotates only the changed lines (--base \$BASE_SHA)" \
  'grep -qF "scripts/prose-lint --github --base \"\$BASE_SHA\" " <<<"$prose_step"'
check "the prose-lint step reads the NUL-separated names with mapfile -d ''" \
  'grep -qF "mapfile -d '"''"' -t files" <<<"$prose_step"'
check "the prose-lint step fetches the base before the diff" \
  'fetch=$(grep -nF "git fetch --no-tags origin \"\$BASE_SHA\"" <<<"$prose_step" | cut -d: -f1); diff=$(grep -nF " diff -z " <<<"$prose_step" | cut -d: -f1); [ -n "$fetch" ] && [ -n "$diff" ] && [ "$fetch" -lt "$diff" ]'
# A shallow fetch makes the base a commit with no parents: the SEED_COMMIT test of bundles.test.ts then fails.
check "the prose-lint step fetches the base with no --depth" '! grep -qE "git fetch .*--depth" <<<"$prose_step"'
check "the prose-lint step has no process substitution around git diff" '! grep -qF "<(git" <<<"$prose_step"'

# The run script of the step, in a git repo with a commit that adds a file with a non-ASCII name
# and a file whose name starts with "--".
# "git fetch" does nothing: the repo has no remote.
prose_run=$(sed -n '/^        run: |$/,$p' <<<"$prose_step" | tail -n +2 | sed 's/^          //')
step_tmp=$(mktemp -d)
trap 'rm -rf "$step_tmp"' EXIT
mkdir -p "$step_tmp/bin" "$step_tmp/repo/scripts" "$step_tmp/runner"
# Git config of the test only: no user config, no global hooks, no commit signing.
export GIT_CONFIG_GLOBAL="$step_tmp/gitconfig" GIT_CONFIG_NOSYSTEM=1
git config -f "$GIT_CONFIG_GLOBAL" user.name test
git config -f "$GIT_CONFIG_GLOBAL" user.email test@example.com
cat >"$step_tmp/bin/git" <<EOF
#!/bin/bash
[ "\$1" = fetch ] && exit 0
exec $(command -v git) "\$@"
EOF
chmod +x "$step_tmp/bin/git"
cp -R scripts/prose-lint scripts/prose-lint.d "$step_tmp/repo/scripts/"
(
  cd "$step_tmp/repo" && git init -q && git commit -q --allow-empty -m base
  printf 'a guard\n' >"$step_tmp/repo/café.md"
  printf 'a guard\n' >"$step_tmp/repo/--x.md"
  git add . && git commit -q -m change
)
base=$(git -C "$step_tmp/repo" rev-list --max-parents=0 HEAD)
# run_step BASE_SHA runs the step in the repo and prints its output, then "exit N".
run_step() {
  (cd "$step_tmp/repo" && PATH="$step_tmp/bin:$PATH" BASE_SHA=$1 RUNNER_TEMP="$step_tmp/runner" bash -c "$prose_run" 2>/dev/null; echo "exit $?")
}
check "the prose-lint step lints a changed file with a non-ASCII name" \
  'out=$(run_step "$base"); grep -qF "::warning file=café.md,line=1::guard:" <<<"$out" && [ "$(tail -n 1 <<<"$out")" = "exit 1" ]'
check "the prose-lint step lints a changed file whose name starts with \"--\"" \
  'out=$(run_step "$base"); grep -qF "::warning file=--x.md,line=1::guard:" <<<"$out"'
check "the prose-lint step fails when git diff fails" \
  'out=$(run_step 0000000000000000000000000000000000000000); [ "$(tail -n 1 <<<"$out")" != "exit 0" ]'
check "the prose-lint step cannot fail the job" 'grep -qx "        continue-on-error: true" <<<"$prose_step"'
check "the prose-lint step keeps its exit code in the log: no || true" '! grep -q "|| *true" <<<"$prose_step"'

# The test report step: from its "- name:" line to the next step, or to the end of the file.
report_step=$(awk '/^      - name: Test report$/ { on = 1; print; next } on && /^      - / { exit } on' .github/workflows/ci.yml)
check "one test report step in the workflow" '[ "$(grep -c "^      - name: Test report$" .github/workflows/ci.yml)" = 1 ]'
check "pnpm test writes the vitest reports to the dir of the report" \
  'grep -A 2 -x "      - run: pnpm test" .github/workflows/ci.yml | grep -qxF "          VITEST_REPORT_DIR: \${{ runner.temp }}/vitest"'
check "the test report step comes after pnpm test" \
  'test=$(grep -nx "      - run: pnpm test" .github/workflows/ci.yml | cut -d: -f1); rep=$(grep -nx "      - name: Test report" .github/workflows/ci.yml | cut -d: -f1); [ -n "$test" ] && [ -n "$rep" ] && [ "$test" -lt "$rep" ]'
check "the test report step writes the 10 slowest files to the job summary" \
  'grep -qF "scripts/test-report \"\$RUNNER_TEMP/vitest\" 10 >> \"\$GITHUB_STEP_SUMMARY\"" <<<"$report_step"'
check "the test report step runs also after a failed test" 'grep -qx "        if: always()" <<<"$report_step"'
check "the test report step cannot fail the job" 'grep -qx "        continue-on-error: true" <<<"$report_step"'

# setup-node before pnpm/action-setup: the VM of the self-hosted runner has no node, and the
# install script of pnpm/action-setup calls node.
check "node is set up before pnpm/action-setup" \
  'node=$(grep -n "^      - uses: actions/setup-node@" .github/workflows/ci.yml | head -n 1 | cut -d: -f1); pnpm=$(grep -n "^      - uses: pnpm/action-setup@" .github/workflows/ci.yml | cut -d: -f1); [ -n "$node" ] && [ -n "$pnpm" ] && [ "$node" -lt "$pnpm" ]'

# No step runs the Quint specs (WT-1123): the typecheck step runs the root script, which skips them, as pnpm test does.
check "the typecheck step runs the root pnpm typecheck" 'grep -qx "      - run: pnpm typecheck" .github/workflows/ci.yml'
check "no step runs pnpm -r typecheck" '! grep -vE "^ *#" .github/workflows/ci.yml | grep -qE "pnpm +-r +typecheck"'
check "no step runs the specs package" '! grep -vE "^ *#" .github/workflows/ci.yml | grep -qE "@watchtower/specs|specs/quint|check\.sh"'
check "the root typecheck and test scripts skip the specs package" \
  'node -e "const s = require(\"./package.json\").scripts; process.exit([s.typecheck, s.test].every((c) => c.includes(\"--filter '"'"'!@watchtower/specs'"'"'\")) ? 0 : 1)"'

# A git older than 2.32 ignores GIT_CONFIG_GLOBAL: the --global option of git config in a shell test
# then writes the ~/.gitconfig of the user. A test writes its git config with -f "$GIT_CONFIG_GLOBAL" (WT-733).
check "no shell test writes the git config with --global" '! grep -rqE "git config +[-]-global" test/ packages/*/test/'

[ "$fails" = 0 ] || { echo "$fails failed"; exit 1; }
