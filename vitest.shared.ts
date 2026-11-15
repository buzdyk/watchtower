// The cap of the vitest workers of each package. Up to 5 runs of the runner test at a time on one host,
// and with no cap each vitest uses about one worker for each core. VITEST_MAX_WORKERS sets the cap: each
// run gets 2 (RUN_ENV of the runner), and vitest also reads it and sets maxWorkers itself. A vitest that a
// person starts by hand, with no env, gets 2 too.
export const maxWorkers = Number.parseInt(process.env.VITEST_MAX_WORKERS ?? "") || 2;
