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
