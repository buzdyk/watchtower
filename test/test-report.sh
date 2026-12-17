#!/bin/bash
# Checks scripts/test-report on fixture reports, reportConfig and timeReport of vitest.shared.ts in unit rows, and the
# report config of each package with one resolve of its vitest config.
set -u
cd "$(dirname "$0")/.."
fails=0

check() {
  if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi
}

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/reports" "$tmp/empty" "$tmp/pkgs/a" "$tmp/pkgs/b" "$tmp/pkgs/c"
# The fake packages dir: a has a vitest.config.ts, b has a vite.config.ts, c has no vitest config.
touch "$tmp/pkgs/a/vitest.config.ts" "$tmp/pkgs/b/vite.config.ts" "$tmp/pkgs/c/package.json"
export TEST_REPORT_PACKAGES="$tmp/pkgs"

# api: 12 files, file i takes i*100 ms. The run starts at 1000 ms and ends at 2200 ms, so the wall time is 1.20 s.
# api also has 12 tests: test i takes i*100 ms, with a limit of 1000 ms, so tests 10 to 12 are at or past the limit.
# Test 12 has Markdown special characters and a newline in its name. contract: 1 file, and no tests (a report of an
# older format). runner: a file with 1.5 s of setup and no test time (the total is in its ms), then a file of 0.2 s.
node -e '
  const write = (name, report) => require("fs").writeFileSync(`${process.argv[1]}/${name}.json`, JSON.stringify(report));
  const files = Array.from({ length: 12 }, (_, i) => ({ name: `/w/packages/api/src/f${i + 1}.test.ts`, ms: (i + 1) * 100 }));
  const tests = Array.from({ length: 12 }, (_, i) => ({
    file: `/w/packages/api/src/f${i + 1}.test.ts`,
    name: `suite > t${i + 1}${i === 11 ? " a|b <c> *d*\n  e" : ""}`,
    ms: (i + 1) * 100,
    timeoutMs: 1000,
  }));
  write("api", { startTime: 1000, endTime: 2200, files, tests });
  write("contract", { startTime: 0, endTime: 260, files: [{ name: "/w/packages/contract/src/a.test.ts", ms: 250 }] });
  write("runner", { startTime: 0, endTime: 1800, files: [
    { name: "/w/packages/runner/src/quick.test.ts", ms: 200 },
    { name: "/w/packages/runner/src/setup.test.ts", ms: 1500 },
  ], tests: [
    { file: "/w/packages/runner/src/quick.test.ts", name: "quick", ms: 50, timeoutMs: 5000 },
    { file: "/w/packages/runner/src/quick.test.ts", name: "no limit", ms: 150, timeoutMs: 0 },
  ] });
' "$tmp/reports"

out=$(scripts/test-report "$tmp/reports"); rc=$?
check "exit 0 on good reports" '[ "$rc" = 0 ]'
check "a row with the wall time and the file count of each package" \
  'grep -qxF "| api | 1.20 s | 12 |" <<<"$out" && grep -qxF "| contract | 0.26 s | 1 |" <<<"$out"'
check "the 10 slowest files of a package, slowest first, by default" \
  '[ "$(grep -c "^| \`src/f.*\` | [0-9.]* s |$" <<<"$out")" = 10 ] && [ "$(grep -m 1 "^| \`src/f" <<<"$out")" = "| \`src/f12.test.ts\` | 1.20 s |" ] && ! grep -qF "src/f2.test.ts" <<<"$out" && [ "$(grep -c "| suite > t" <<<"$out")" = 10 ] && ! grep -qF "| suite > t2 |" <<<"$out"'
check "the files of a package rank by the ms of the report (setup included), slowest first" \
  'grep -A 5 -xF "### runner: the 2 slowest test files" <<<"$out" | tail -n 2 | tr "\n" "/" | grep -qxF "| \`src/setup.test.ts\` | 1.50 s |/| \`src/quick.test.ts\` | 0.20 s |/"'
check "the slowest tests of a package below its table of files, slowest first, with the time, the limit and the percent" \
  'grep -A 6 -xF "### runner: the 2 slowest tests" <<<"$out" | tail -n 4 | tr "\n" "/" | grep -qxF "| File | Test | Time | Limit | Time / limit |/| -- | -- | --: | --: | --: |/| \`src/quick.test.ts\` | no limit | 0.15 s | none | |/| \`src/quick.test.ts\` | quick | 0.05 s | 5.00 s | 1 % |/" && [ "$(grep -n "### runner:" <<<"$out" | cut -d: -f3 | tr "\n" "/")" = " the 2 slowest test files/ the 2 slowest tests/" ]'
check "a test that passed its limit is in the table, with a percent of 100 or more; a name is plain text on one line" \
  'grep -qxF "| \`src/f12.test.ts\` | suite > t12 a\\|b \\<c> \\*d\\* e | 1.20 s | 1.00 s | 120 % |" <<<"$out" && grep -qxF "| \`src/f10.test.ts\` | suite > t10 | 1.00 s | 1.00 s | 100 % |" <<<"$out"'
check "a report of an older format, with no tests: the file table and no test table" \
  'grep -qF "### contract: the 1 slowest test files" <<<"$out" && ! grep -qF "### contract: the 0 slowest tests" <<<"$out" && [ "$(grep -c "### contract:" <<<"$out")" = 1 ]'
check "N sets the number of files and the number of tests" \
  'out3=$(scripts/test-report "$tmp/reports" 3); [ "$(grep -c "^| \`src/f.*\` | [0-9.]* s |$" <<<"$out3")" = 3 ] && grep -qF "### api: the 3 slowest test files" <<<"$out3" && grep -qF "### api: the 3 slowest tests" <<<"$out3" && [ "$(grep -c "| suite > t" <<<"$out3")" = 3 ]'

printf 'not json' >"$tmp/reports/web.json"
out=$(scripts/test-report "$tmp/reports"); rc=$?
check "a report that does not parse: a row of its own, the other packages stay, exit 1" \
  '[ "$rc" = 1 ] && grep -q "^| web | the report does not parse" <<<"$out" && grep -qxF "| api | 1.20 s | 12 |" <<<"$out"'

mkdir -p "$tmp/a-only"
cp "$tmp/reports/api.json" "$tmp/a-only/a.json"
out=$(scripts/test-report "$tmp/a-only"); rc=$?
check "a package with a vitest config and no report: a no report row, the other packages stay, exit 0" \
  '[ "$rc" = 0 ] && grep -qxF "| b | no report | |" <<<"$out" && grep -qxF "| a | 1.20 s | 12 |" <<<"$out" && ! grep -qF "| c |" <<<"$out"'

check "no reports: a line that says so" \
  'scripts/test-report "$tmp/empty" | grep -qF "No vitest reports in"'
out=$(scripts/test-report "$tmp/none"); rc=$?
check "no dir: a no report row for each package with a vitest config" \
  '[ "$rc" = 0 ] && [ "$(grep -c "| no report |" <<<"$out")" = 2 ] && grep -qxF "| a | no report | |" <<<"$out" && grep -qxF "| b | no report | |" <<<"$out"'
check "a dir that is a file: exit 1" '! scripts/test-report "$tmp/reports/api.json" >/dev/null 2>&1'
check "a packages dir that does not exist: an error line, no stack, exit 1" \
  'err=$(TEST_REPORT_PACKAGES="$tmp/nopkgs" scripts/test-report "$tmp/empty" 2>&1 >/dev/null); [ "$?" = 1 ] && [ "$(wc -l <<<"$err")" = 1 ] && grep -qF "scripts/test-report: cannot read the packages dir $tmp/nopkgs: ENOENT" <<<"$err"'
repo_pkgs=0
for dir in packages/*/; do [ -f "$dir/vitest.config.ts" ] || [ -f "$dir/vite.config.ts" ] && repo_pkgs=$((repo_pkgs + 1)); done
check "TEST_REPORT_PACKAGES not set: a no report row for each package of this repo with a vitest config" \
  'out=$(env -u TEST_REPORT_PACKAGES scripts/test-report "$tmp/none"); [ "$(grep -c "| no report |" <<<"$out")" = "$repo_pkgs" ] && grep -qxF "| api | no report | |" <<<"$out"'
check "a bad N: exit 2" 'scripts/test-report "$tmp/reports" 0 >/dev/null 2>&1; [ "$?" = 2 ]'

# The unit rows of vitest.shared.ts, in one node process. Each row prints "ok   <name>" or "FAIL <name>".
# GITHUB_ACTIONS=true: the default reporters of vitest include "github-actions".
units=$(GITHUB_ACTIONS=true node --input-type=module -e '
  const { reportConfig, timeReport } = await import("./vitest.shared.ts");
  const { configDefaults } = await import("vitest/config");
  // reporters gives the names of the reporters of a config, "time <file>" for the time reporter.
  const reporters = (c) => (c.reporters ? c.reporters.map((x) => (typeof x === "string" ? x : `time ${x.file}`)) : c);
  const defaults = configDefaults.reporters;
  const times = (env, prepare, setup, collect, duration) => () => ({
    environmentSetupDuration: env, prepareDuration: prepare, setupDuration: setup, collectDuration: collect, duration,
  });
  // test gives a test case of vitest: its full name, its own limit, its state and its time (undefined: it did not run).
  const test = (fullName, timeout, state, duration) => ({
    fullName,
    options: { timeout },
    result: () => ({ state }),
    diagnostic: () => (duration === undefined ? undefined : { duration }),
  });
  // mod gives a test module of vitest with a testTimeout of 5000.
  const mod = (moduleId, diagnostic, tests = []) => ({
    moduleId, diagnostic, project: { config: { testTimeout: 5000 } }, children: { allTests: () => tests },
  });
  const rows = [
    ["reportConfig: no dir: no change to the config", () => reportConfig(undefined, "/w/packages/api"), {}],
    ["reportConfig: an empty dir: no change to the config", () => reportConfig("", "/w/packages/api"), {}],
    [
      "reportConfig: the default reporters of the env, github-actions included, then the time reporter",
      () => defaults.includes("github-actions") && reporters(reportConfig("/r", "/w/packages/api")),
      [...defaults, "time /r/api.json"],
    ],
    [
      "reportConfig: the slashes at the end of the dir go",
      () => reporters(reportConfig("/r//", "/w/packages/api")).at(-1),
      "time /r/api.json",
    ],
    [
      "reportConfig: a cwd with backslashes gives the name of its last dir",
      () => reporters(reportConfig("/r", "C:\\w\\packages\\web\\")).at(-1),
      "time /r/web.json",
    ],
    [
      "timeReport: the time of a file is its setup, import, collection and tests; a file with a long setup ranks first",
      () => timeReport(10, 2000, [
        mod("/w/a.test.ts", times(0, 0, 0, 0, 300)),
        mod("/w/b.test.ts", times(100, 50, 1500, 200, 10)),
      ]),
      { startTime: 10, endTime: 2000, files: [{ name: "/w/b.test.ts", ms: 1860 }, { name: "/w/a.test.ts", ms: 300 }], tests: [] },
    ],
    [
      "timeReport: the tests of all files, slowest first, with their own limit or testTimeout; a test past its limit stays; no skipped test",
      () => timeReport(0, 1, [
        mod("/w/a.test.ts", times(0, 0, 0, 0, 0), [
          test("a > quick", undefined, "passed", 20),
          test("a > skipped", undefined, "skipped", 0),
          test("a > skipped, no time", undefined, "skipped", undefined),
          test("a > late", 50, "failed", 60),
        ]),
        mod("/w/b.test.ts", times(0, 0, 0, 0, 0), [
          test("b > mid", 100, "passed", 40),
          test("b > pending", undefined, "pending", undefined),
        ]),
      ]).tests,
      [
        { file: "/w/a.test.ts", name: "a > late", ms: 60, timeoutMs: 50 },
        { file: "/w/b.test.ts", name: "b > mid", ms: 40, timeoutMs: 100 },
        { file: "/w/a.test.ts", name: "a > quick", ms: 20, timeoutMs: 5000 },
      ],
    ],
    [
      "timeReport: at most 10 tests",
      () => timeReport(0, 1, [
        mod(
          "/w/a.test.ts",
          times(0, 0, 0, 0, 0),
          Array.from({ length: 12 }, (_, i) => test(`t${i + 1}`, undefined, "passed", i + 1)),
        ),
      ]).tests.map((t) => t.name).join(),
      "t12,t11,t10,t9,t8,t7,t6,t5,t4,t3",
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

# wiring DIR prints "ok <file>" when the resolved config of DIR has the default reporters of vitest, then the time
# reporter, with GITHUB_ACTIONS=true and VITEST_REPORT_DIR=/r/. Else it prints the reporters.
wiring() {
  (
    cd "$1" || exit 1
    GITHUB_ACTIONS=true VITEST_REPORT_DIR=/r/ node --input-type=module -e '
      const { resolveConfig } = await import("vitest/node");
      const { configDefaults } = await import("vitest/config");
      const r = await resolveConfig({ run: true });
      const names = r.test.reporters.map((x) => (Array.isArray(x) ? x[0] : typeof x === "string" ? x : `time ${x.file}`));
      const time = names.at(-1) ?? "";
      const ok = time.startsWith("time ") && names.slice(0, -1).join() === configDefaults.reporters.join();
      console.log(ok ? `ok ${time.slice(5)}` : names.join(","));
    ' 2>/dev/null
  )
}

for dir in packages/*/; do
  dir=${dir%/}
  [ -f "$dir/vitest.config.ts" ] || [ -f "$dir/vite.config.ts" ] || continue
  check "$dir: the config has the report config: VITEST_REPORT_DIR set gives a time report at <dir>/$(basename "$dir").json" \
    '[ "$(wiring "$dir")" = "ok /r/$(basename "$dir").json" ]'
done

[ "$fails" = 0 ] || { echo "$fails failed"; exit 1; }
