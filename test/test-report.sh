#!/bin/bash
# Checks scripts/test-report on fixture reports, and the JSON report of the vitest config of each package
# (vitest.shared.ts): with VITEST_REPORT_DIR set, vitest writes <dir>/<package dir>.json, and keeps its default reporters.
set -u
cd "$(dirname "$0")/.."
fails=0

check() {
  if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi
}

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/reports" "$tmp/empty"

# api: 12 files, file i takes i*100 ms and ends at 1000 + i*100 ms. The run starts at 1000 ms, so the
# wall time is 1.20 s. contract: 1 file.
node -e '
  const files = Array.from({ length: 12 }, (_, i) => ({
    name: `/w/packages/api/src/f${i + 1}.test.ts`, startTime: 1000, endTime: 1000 + (i + 1) * 100,
  }));
  require("fs").writeFileSync(process.argv[1] + "/api.json", JSON.stringify({ startTime: 1000, testResults: files }));
  require("fs").writeFileSync(process.argv[1] + "/contract.json", JSON.stringify({
    startTime: 0, testResults: [{ name: "/w/packages/contract/src/a.test.ts", startTime: 10, endTime: 260 }],
  }));
' "$tmp/reports"

out=$(scripts/test-report "$tmp/reports"); rc=$?
check "exit 0 on good reports" '[ "$rc" = 0 ]'
check "a row with the wall time and the file count of each package" \
  'grep -qxF "| api | 1.20 s | 12 |" <<<"$out" && grep -qxF "| contract | 0.26 s | 1 |" <<<"$out"'
check "the 10 slowest files of a package, slowest first, by default" \
  '[ "$(grep -c "^| \`src/f" <<<"$out")" = 10 ] && [ "$(grep -m 1 "^| \`src/f" <<<"$out")" = "| \`src/f12.test.ts\` | 1.20 s |" ] && ! grep -qF "src/f2.test.ts" <<<"$out"'
check "N sets the number of files" \
  'out3=$(scripts/test-report "$tmp/reports" 3); [ "$(grep -c "^| \`src/f" <<<"$out3")" = 3 ] && grep -qF "### api: the 3 slowest test files" <<<"$out3"'

printf 'not json' >"$tmp/reports/web.json"
out=$(scripts/test-report "$tmp/reports"); rc=$?
check "a report that does not parse: a row of its own, the other packages stay, exit 1" \
  '[ "$rc" = 1 ] && grep -q "^| web | the report does not parse" <<<"$out" && grep -qxF "| api | 1.20 s | 12 |" <<<"$out"'

check "no reports: a line that says so" \
  'scripts/test-report "$tmp/empty" | grep -qF "No vitest reports in"'
check "no dir: exit 1" '! scripts/test-report "$tmp/none" 2>/dev/null'
check "a bad N: exit 2" 'scripts/test-report "$tmp/reports" 0 >/dev/null 2>&1; [ "$?" = 2 ]'

# resolve DIR [REPORT_DIR] prints the reporters and the JSON output file of the resolved config of DIR.
resolve() {
  (
    cd "$1" || exit 1
    if [ $# = 1 ]; then unset VITEST_REPORT_DIR; else export VITEST_REPORT_DIR=$2; fi
    node --input-type=module -e '
      const { resolveConfig } = await import("vitest/node");
      const r = await resolveConfig({ run: true });
      const names = r.test.reporters.map((x) => (Array.isArray(x) ? x[0] : x));
      const out = r.test.outputFile;
      console.log(names.join(","), typeof out === "object" ? out.json : out ?? "");
    ' 2>/dev/null
  )
}

for dir in packages/*/; do
  dir=${dir%/}
  [ -f "$dir/vitest.config.ts" ] || [ -f "$dir/vite.config.ts" ] || continue
  # With no report dir, vitest keeps its own default reporter: it depends on the env, for example "minimal" in an agent.
  check "$dir: VITEST_REPORT_DIR not set: no JSON report" 'out=$(resolve "$dir"); [ -n "$out" ] && [ "${out#* }" = "" ] && ! grep -q json <<<"$out"'
  # With a report dir, the JSON reporter comes after the default reporters: on GitHub Actions they include
  # "github-actions", which writes the annotations and the job summary of vitest.
  check "$dir: VITEST_REPORT_DIR set: the default reporters of the env, then a JSON report at <dir>/$(basename "$dir").json" \
    'defaults=$(GITHUB_ACTIONS=true resolve "$dir"); defaults=${defaults% *}; grep -q github-actions <<<"$defaults" && [ "$(GITHUB_ACTIONS=true resolve "$dir" /r/)" = "$defaults,json /r/$(basename "$dir").json" ]'
done

[ "$fails" = 0 ] || { echo "$fails failed"; exit 1; }
