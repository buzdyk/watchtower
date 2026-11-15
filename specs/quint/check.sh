#!/usr/bin/env bash
# Checks each spec: typecheck, the witness tests (quint test), and the simulator with the invariant inv
# (quint run). A failure stops the check. SAMPLES sets the number of random traces of each spec, STEPS
# their length when the line of the spec names none. verify runs the model checker (Apalache) instead of the
# simulator, to the depth STEPS for each spec: it needs Java. ONLY (for example ONLY=pr.qnt,base.qnt) checks only these files
# of SPECS and each file that imports one of them, directly or through another file.
set -euo pipefail
cd "$(dirname "$0")"
command -v quint >/dev/null || PATH="$PWD/node_modules/.bin:$PATH"

# A failed step gives its command and its exit code, also a step that fails with no output, for example on a crash
# or an OOM kill (137). The output of a failed quint run goes first: it has the trace that breaks the rule.
run_out=$(mktemp)
trap 'rm -f "$run_out"' EXIT
trap 'rc=$?; [[ $BASH_COMMAND == "quint run "* ]] && cat "$run_out"; echo "check.sh: $BASH_COMMAND failed with exit code $rc" >&2; exit $rc' ERR

# Each spec as <file>:<main module>[:<step>[:<steps>]]. A new segment adds its line. The step of the simulator and the
# model checker is step when the line names none. The length of the traces of test is steps, else STEPS. verify
# always uses STEPS: a length for the simulator can be too deep for the model checker. process.qnt names its length
# (see its step).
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

# A run of the runner (WATCHTOWER_RUN) shares the host with the other runs, so the simulator and the model checker stay
# small there: with no ONLY the check does nothing, and SAMPLES is at most 200. A person runs the full check by hand.
if [[ -n ${WATCHTOWER_RUN:-} && $mode != typecheck ]]; then
  if [[ -z ${ONLY:-} ]]; then
    echo "check.sh: a run of the runner checks no spec with no ONLY. Use ONLY=<spec>.qnt (specs/quint/README.md)."
    exit 0
  fi
  (( SAMPLES > 200 )) && SAMPLES=200
fi

# The files to check: with ONLY, the files that it names, then each file that imports a file of the set (an import line
# with from "./<name>"), until the set stays the same. With no ONLY, all files.
declare -A selected=()
if [[ -n ${ONLY:-} ]]; then
  names=$(for spec in "${SPECS[@]}"; do echo "${spec%%:*}"; done | sort -u)
  IFS=, read -ra only <<<"$ONLY"
  for name in "${only[@]}"; do
    if ! grep -qxF -- "$name" <<<"$names"; then
      echo "check.sh: ONLY names $name, which is not a file of SPECS:" $names >&2
      exit 2
    fi
    selected[$name]=1
  done
  grown=1
  while (( grown )); do
    grown=0
    for file in *.qnt; do
      [[ -n ${selected[$file]:-} ]] && continue
      for dep in $(sed -nE 's/^[[:space:]]*import .* from "\.\/([^"]+)".*/\1/p' "$file"); do
        if [[ -n ${selected[$dep.qnt]:-} ]]; then
          selected[$file]=1
          grown=1
          break
        fi
      done
    done
  done
  echo "== ONLY: $(printf '%s\n' "${!selected[@]}" | sort | xargs)"
fi

for spec in "${SPECS[@]}"; do
  IFS=: read -r file main step steps <<<"$spec"
  [[ -z ${ONLY:-} || -n ${selected[$file]:-} ]] || continue
  step=${step:-step}
  steps=${steps:-$STEPS}
  echo "== $file ($main)"
  case $mode in
    typecheck) quint typecheck "$file" ;;
    test)
      quint typecheck "$file"
      quint test "$file" --main "$main"
      # A run that passes gives its result line. The ERR trap gives all the output of a run that fails.
      quint run "$file" --main "$main" --step "$step" --invariant inv --max-samples "$SAMPLES" --max-steps "$steps" >"$run_out" 2>&1
      grep -E '^\[ok\]' "$run_out"
      ;;
    verify)
      # quint 0.33.1 cannot flatten the aliased imports of process_map.qnt (QNT404). Its modules only wrap the other
      # specs, which verify checks.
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
if [[ $mode == test && ( -z ${ONLY:-} || -n ${selected[process_map.qnt]:-} ) ]]; then
  echo "== process map export"
  node export-process-map.mjs --check
fi
