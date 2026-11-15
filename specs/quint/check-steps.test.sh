#!/usr/bin/env bash
# Checks that check.sh verify gives each spec the depth STEPS, also a spec whose line in SPECS names its own length.
# A stub quint first on PATH writes its arguments, so no model checker runs.
set -euo pipefail
# The test checks check.sh as a person runs it, also in a run of the runner.
unset WATCHTOWER_RUN
cd "$(dirname "$0")"
# ONLY of the caller would select fewer specs than the test expects.
unset ONLY

stub=$(mktemp -d)
trap 'rm -rf "$stub"' EXIT
cat >"$stub/quint" <<'EOF'
#!/usr/bin/env bash
echo "quint $*"
EOF
chmod +x "$stub/quint"

out=$(PATH="$stub:$PATH" STEPS=7 bash check.sh verify)
line=$(grep -E '^quint verify process\.qnt ' <<<"$out")
if ! grep -qE -- '--max-steps 7$' <<<"$line"; then
  echo "check.sh verify did not give process.qnt the depth STEPS=7: $line" >&2
  exit 1
fi
if grep -E '^quint verify ' <<<"$out" | grep -vqE -- '--max-steps 7$'; then
  echo "check.sh verify gave a spec a depth other than STEPS=7:" >&2
  grep -E '^quint verify ' <<<"$out" >&2
  exit 1
fi
echo "ok: check.sh verify gives each spec the depth STEPS"
