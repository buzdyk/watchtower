import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { configDefaults } from "vitest/config";
import type { ModuleDiagnostic, Reporter, TestModule } from "vitest/node";

// The cap of the vitest workers of each package. Many runs of the runner test at the same time on one host.
// With no cap, each vitest uses about one worker for each core. VITEST_MAX_WORKERS sets the cap:
// unset or empty gives 2, a positive integer gives that number, and another value is an error.
// Vitest also reads a non-empty VITEST_MAX_WORKERS and uses it over the config value.
export function parseMaxWorkers(value: string | undefined): number {
  if (value === undefined || value === "") return 2;
  if (/^[1-9]\d*$/.test(value)) return Number(value);
  throw new Error(`VITEST_MAX_WORKERS must be a positive integer, not ${JSON.stringify(value)}`);
}

export const maxWorkers = parseMaxWorkers(process.env.VITEST_MAX_WORKERS);

// The test report of the CI job (docs/ci.md). With VITEST_REPORT_DIR set, vitest also writes a time report of the
// package to <dir>/<package dir>.json. The time reporter comes after the default reporters of vitest, which depend on
// the env: for example "minimal" in an agent, and "github-actions" when GITHUB_ACTIONS is "true". scripts/test-report
// reads the reports.
export function reportConfig(dir: string | undefined, cwd: string): { reporters?: Array<string | Reporter> } {
  if (dir === undefined || dir === "") return {};
  const name = cwd.split(/[\\/]/).filter(Boolean).pop() ?? "package";
  return { reporters: [...configDefaults.reporters, new TimeReporter(`${dir.replace(/\/+$/, "")}/${name}.json`)] };
}

// The times of a test module that vitest gives in its diagnostic, in ms.
type ModuleTimes = Pick<
  ModuleDiagnostic,
  "environmentSetupDuration" | "prepareDuration" | "collectDuration" | "setupDuration" | "duration"
>;

export interface TimeReport {
  // The start of vitest and the end of the run, in ms since the epoch.
  startTime: number;
  endTime: number;
  // Each test file with its time in ms, slowest first.
  files: Array<{ name: string; ms: number }>;
}

// timeReport gives the time report of a run. The time of a file is the sum of its environment setup, its preparation,
// its setupFiles, its import and collection (top-level await included), and its tests and hooks (beforeAll and
// afterAll included).
export function timeReport(
  startTime: number,
  endTime: number,
  modules: ReadonlyArray<{ moduleId: string; diagnostic(): ModuleTimes }>,
): TimeReport {
  const files = modules.map((m) => {
    const d = m.diagnostic();
    const ms = d.environmentSetupDuration + d.prepareDuration + d.setupDuration + d.collectDuration + d.duration;
    return { name: m.moduleId, ms };
  });
  return { startTime, endTime, files: files.sort((a, b) => b.ms - a.ms) };
}

// TimeReporter writes the time report of the run to file. It makes the dir of the file.
export class TimeReporter implements Reporter {
  readonly file: string;
  private startTime = Date.now();
  constructor(file: string) {
    this.file = file;
  }
  onInit(): void {
    this.startTime = Date.now();
  }
  onTestRunEnd(modules: ReadonlyArray<TestModule>): void {
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, `${JSON.stringify(timeReport(this.startTime, Date.now(), modules), null, 2)}\n`);
  }
}

export const report = reportConfig(process.env.VITEST_REPORT_DIR, process.cwd());
