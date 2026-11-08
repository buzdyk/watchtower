#!/usr/bin/env bash
# Checks each spec: typecheck, the witness tests (quint test), and the simulator with the invariant inv
# (quint run). A failure stops the check. SAMPLES sets the number of random traces of each spec, STEPS
# their length when the line of the spec names none. verify runs the model checker (Apalache) instead of the
# simulator, to the depth STEPS for each spec: it needs Java.
set -euo pipefail
cd "$(dirname "$0")"
command -v quint >/dev/null || PATH="$PWD/node_modules/.bin:$PATH"

# Each spec as <file>:<main module>[:<step>[:<steps>]]. A new segment adds its line. The step of the simulator and the
# model checker is step when the line names none. The length of the traces of test is steps, else STEPS. verify
# always uses STEPS: a length for the simulator can be too deep for the model checker. process.qnt names 100 steps:
# with them, about one of 20 of its traces gets to a merge by the runner.
SPECS=(
  base.qnt:base_machine
  ask_resume.qnt:ask_resume
  runner.qnt:runner:partitionStep
  pr.qnt:pr
  implementation.qnt:implementation
  extractions.qnt:extractions
  issue.qnt:issue
  process.qnt:process:step:100
  process_map.qnt:run_map
  process_map.qnt:issue_map
  process_map.qnt:pr_map
)

mode=${1:-test}
SAMPLES=${SAMPLES:-2000}
STEPS=${STEPS:-30}

for spec in "${SPECS[@]}"; do
  IFS=: read -r file main step steps <<<"$spec"
  step=${step:-step}
  steps=${steps:-$STEPS}
  echo "== $file ($main)"
  case $mode in
    typecheck) quint typecheck "$file" ;;
    test)
      quint typecheck "$file"
      quint test "$file" --main "$main"
      # The output of a failed run has the trace that breaks the rule. A run that passes gives its result line. A
      # failure also gives the exit code, as a run that fails can have no output.
      rc=0
      out=$(quint run "$file" --main "$main" --step "$step" --invariant inv --max-samples "$SAMPLES" --max-steps "$steps" 2>&1) || rc=$?
      if (( rc != 0 )); then
        echo "$out"
        echo "quint run failed with exit code $rc" >&2
        exit 1
      fi
      grep -E '^\[ok\]' <<<"$out"
      ;;
    verify)
      # The flattener of quint 0.33.1 does not carry the names of a module that process_map.qnt imports with an
      # alias (base_machine as B, issue as I, pr as P), so verify fails on it with QNT404 before Apalache starts.
      # Its main modules only wrap the machines of the other specs, and verify checks those specs. So verify skips
      # process_map.qnt.
      if [[ $file == process_map.qnt ]]; then
        echo "skipped: the flattener of quint 0.33.1 cannot flatten the aliased imports of $file"
        continue
      fi
      quint verify "$file" --main "$main" --step "$step" --invariant inv --max-steps "$STEPS"
      ;;
    *) echo "usage: check.sh [typecheck|test|verify]" >&2; exit 2 ;;
  esac
done

# The JSON of the Process tab of the web app must be the export of process_map.qnt.
if [[ $mode == test ]]; then
  echo "== process map export"
  node export-process-map.mjs --check
fi
