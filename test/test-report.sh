#!/bin/bash
# Checks scripts/test-report on fixture reports, the time report of vitest.shared.ts, and the report config of each
# package: with VITEST_REPORT_DIR set, vitest writes <dir>/<package dir>.json, and keeps its default reporters.
set -u
cd "$(dirname "$0")/.."
fails=0

check() {
  if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi
}

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/reports" "$tmp/empty"

# api: 12 files, file i takes i*100 ms. The run starts at 1000 ms and ends at 2200 ms, so the wall time is 1.20 s.
# contract: 1 file. runner: a file with 1.5 s of setup and no test time (the total is in its ms), then a file of 0.2 s.
node -e '
  const write = (name, report) => require("fs").writeFileSync(`${process.argv[1]}/${name}.json`, JSON.stringify(report));
  const files = Array.from({ length: 12 }, (_, i) => ({ name: `/w/packages/api/src/f${i + 1}.test.ts`, ms: (i + 1) * 100 }));
  write("api", { startTime: 1000, endTime: 2200, files });
  write("contract", { startTime: 0, endTime: 260, files: [{ name: "/w/packages/contract/src/a.test.ts", ms: 250 }] });
  write("runner", { startTime: 0, endTime: 1800, files: [
    { name: "/w/packages/runner/src/quick.test.ts", ms: 200 },
    { name: "/w/packages/runner/src/setup.test.ts", ms: 1500 },
  ] });
' "$tmp/reports"

out=$(scripts/test-report "$tmp/reports"); rc=$?
check "exit 0 on good reports" '[ "$rc" = 0 ]'
check "a row with the wall time and the file count of each package" \
  'grep -qxF "| api | 1.20 s | 12 |" <<<"$out" && grep -qxF "| contract | 0.26 s | 1 |" <<<"$out"'
check "the 10 slowest files of a package, slowest first, by default" \
  '[ "$(grep -c "^| \`src/f" <<<"$out")" = 10 ] && [ "$(grep -m 1 "^| \`src/f" <<<"$out")" = "| \`src/f12.test.ts\` | 1.20 s |" ] && ! grep -qF "src/f2.test.ts" <<<"$out"'
check "the files of a package rank by the ms of the report (setup included), slowest first" \
  'grep -A 5 -F "### runner:" <<<"$out" | tail -n 2 | tr "\n" "/" | grep -qxF "| \`src/setup.test.ts\` | 1.50 s |/| \`src/quick.test.ts\` | 0.20 s |/"'
check "N sets the number of files" \
  'out3=$(scripts/test-report "$tmp/reports" 3); [ "$(grep -c "^| \`src/f" <<<"$out3")" = 3 ] && grep -qF "### api: the 3 slowest test files" <<<"$out3"'

printf 'not json' >"$tmp/reports/web.json"
out=$(scripts/test-report "$tmp/reports"); rc=$?
check "a report that does not parse: a row of its own, the other packages stay, exit 1" \
  '[ "$rc" = 1 ] && grep -q "^| web | the report does not parse" <<<"$out" && grep -qxF "| api | 1.20 s | 12 |" <<<"$out"'

mkdir -p "$tmp/api-only"
cp "$tmp/reports/api.json" "$tmp/api-only/"
out=$(scripts/test-report "$tmp/api-only"); rc=$?
check "a package with a vitest config and no report: a no report row, the other packages stay, exit 0" \
  '[ "$rc" = 0 ] && grep -qxF "| web | no report | |" <<<"$out" && grep -qxF "| runner | no report | |" <<<"$out" && grep -qxF "| api | 1.20 s | 12 |" <<<"$out"'

check "no reports: a line that says so" \
  'scripts/test-report "$tmp/empty" | grep -qF "No vitest reports in"'
check "no dir: exit 1" '! scripts/test-report "$tmp/none" 2>/dev/null'
check "a bad N: exit 2" 'scripts/test-report "$tmp/reports" 0 >/dev/null 2>&1; [ "$?" = 2 ]'

# The unit rows of vitest.shared.ts, in one node process. Each row prints "ok   <name>" or "FAIL <name>".
units=$(node --input-type=module -e '
  const { timeReport } = await import("./vitest.shared.ts");
  const times = (env, prepare, setup, collect, duration) => () => ({
    environmentSetupDuration: env, prepareDuration: prepare, setupDuration: setup, collectDuration: collect, duration,
  });
  const rows = [
    [
      "timeReport: the time of a file is its setup, import, collection and tests; a file with a long setup ranks first",
      () => timeReport(10, 2000, [
        { moduleId: "/w/a.test.ts", diagnostic: times(0, 0, 0, 0, 300) },
        { moduleId: "/w/b.test.ts", diagnostic: times(100, 50, 1500, 200, 10) },
      ]),
      { startTime: 10, endTime: 2000, files: [{ name: "/w/b.test.ts", ms: 1860 }, { name: "/w/a.test.ts", ms: 300 }] },
    ],
  ];
  for (const [name, run, want] of rows) {
    let got;
    try { got = JSON.stringify(run()); } catch (err) { got = `error: ${err.message}`; }
    console.log(got === JSON.stringify(want) ? `ok   ${name}` : `FAIL ${name}: got ${got}`);
  }
' 2>&1)
echo "$units"
fails=$((fails + $(grep -c "^FAIL" <<<"$units")))
[ -n "$units" ] && ! grep -qv "^ok \|^FAIL " <<<"$units" || { echo "FAIL the unit rows did not run"; fails=$((fails + 1)); }

# resolve DIR [REPORT_DIR] prints the reporters of the resolved config of DIR, "time" for the time reporter, and the
# file of the time reporter.
resolve() {
  (
    cd "$1" || exit 1
    if [ $# = 1 ]; then unset VITEST_REPORT_DIR; else export VITEST_REPORT_DIR=$2; fi
    node --input-type=module -e '
      const { resolveConfig } = await import("vitest/node");
      const r = await resolveConfig({ run: true });
      const time = r.test.reporters.find((x) => typeof x === "object" && !Array.isArray(x) && "file" in x);
      const names = r.test.reporters.map((x) => (x === time ? "time" : Array.isArray(x) ? x[0] : x));
      console.log(names.join(","), time?.file ?? "");
    ' 2>/dev/null
  )
}

for dir in packages/*/; do
  dir=${dir%/}
  [ -f "$dir/vitest.config.ts" ] || [ -f "$dir/vite.config.ts" ] || continue
  # With no report dir, vitest keeps its own default reporter: it depends on the env, for example "minimal" in an agent.
  check "$dir: VITEST_REPORT_DIR not set: no time report" 'out=$(resolve "$dir"); [ -n "$out" ] && [ "${out#* }" = "" ] && ! grep -q time <<<"$out"'
  # With a report dir, the time reporter comes after the default reporters: on GitHub Actions they include
  # "github-actions", which writes the annotations and the job summary of vitest.
  check "$dir: VITEST_REPORT_DIR set: the default reporters of the env, then a time report at <dir>/$(basename "$dir").json" \
    'defaults=$(GITHUB_ACTIONS=true resolve "$dir"); defaults=${defaults% *}; grep -q github-actions <<<"$defaults" && [ "$(GITHUB_ACTIONS=true resolve "$dir" /r/)" = "$defaults,time /r/$(basename "$dir").json" ]'
done

[ "$fails" = 0 ] || { echo "$fails failed"; exit 1; }
