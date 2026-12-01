import { parseArgs } from "node:util";
import { CreateChat, createClient, CreateWatch, type Team } from "@watchtower/contract";
import { cliCheckout } from "./cli-checkout.ts";
import { createTeamSettings, maxRunsFlag } from "./config.ts";
import { minFreeFromEnv } from "./disk.ts";
import { DRAIN_POLL_MS, drainRunner } from "./drain.ts";
import { WAIT_OPS_IDLE_MS, waitOpsIdle } from "./ops-idle.ts";
import { readPackageDigest } from "./package-digest.ts";
import { teamClient, teamFromEnv, teamIfSet } from "./team.ts";
import { checkToken, ensureTokenClone } from "./token.ts";

// serve and supervise load the runner, the supervisor, the agent SDK and Linear with import(), after their checks:
// the other commands start without them.

const usage = `Usage:
  cli serve [--max-runs 5]
  cli supervise
  cli wait-ops-idle
  cli drain
  cli run [WT-12] [--kind scoping|dev|handoff|merge|answer|chat] [--prompt "text"]
  A run without an issue starts a chat (POST /chats), in the team of WATCHTOWER_TEAM when it is set.
  serve works for the team of WATCHTOWER_TEAM, for example WT, else for the team of the team token of WATCHTOWER_TOKEN.`;

const api = {
  baseUrl: process.env.WATCHTOWER_API_URL ?? "http://localhost:8100",
  token: process.env.WATCHTOWER_TOKEN || undefined,
};
const client = createClient(api);

// The serve loop ticks on each change of the runs or the wakeups (GET /events). The poll is the fallback,
// for a change that the stream loses.
const FALLBACK_POLL_MS = 30_000;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    kind: { type: "string" },
    prompt: { type: "string" },
    "max-runs": { type: "string" },
    // wait-ops-idle and drain: the time between two reads, in ms. For the tests.
    "poll-ms": { type: "string" },
  },
});

switch (positionals[0]) {
  case "serve":
    await serve();
    break;
  case "supervise":
    await supervise();
    break;
  case "wait-ops-idle": {
    const pollMs = values["poll-ms"] === undefined ? WAIT_OPS_IDLE_MS : Number(values["poll-ms"]);
    if (!Number.isInteger(pollMs) || pollMs <= 0) fail("--poll-ms must be a whole number of 1 or more.");
    await waitOpsIdle({ client, pollMs });
    console.error("wait-ops-idle: no ops run is running.");
    break;
  }
  case "drain":
    await drain();
    break;
  case "run": {
    const issue = positionals[1] ?? null;
    let team: Team | undefined;
    try {
      // A chat goes to the team of the runner. A run on an issue goes to the team of the row of the issue. With no
      // row, the api takes the team of the request: the team of the runner.
      team = teamIfSet(process.env);
    } catch (err) {
      fail((err as Error).message);
    }
    // A run without an issue, with no --kind or with --kind chat, starts a chat (ADR 0038). A chat takes no issue.
    if (issue === null && (values.kind === undefined || values.kind === "chat")) {
      const chat = CreateChat.safeParse({ prompt: values.prompt, ...(team && { team }) });
      if (!chat.success) fail(usage);
      const started = await client.chats.start(chat.data);
      console.log(`chat ${started.chat.id}, run ${started.run.id} ${started.run.status}`);
      break;
    }
    const input = CreateWatch.safeParse({ issue, prompt: values.prompt, kind: values.kind });
    if (!input.success) fail(usage);
    const { watch, run } = await client.watches.create(input.data, { team });
    console.log(`watch ${watch.id}, run ${run.id} ${run.status}`);
    break;
  }
  default:
    fail(usage);
}

async function serve(): Promise<void> {
  // The same guard as the Makefile: a run of the runner never starts a second runner against the api.
  if (process.env.WATCHTOWER_RUN) fail("serve: WATCHTOWER_RUN is set: a run of the runner never starts a runner.");
  const token = process.env.LINEAR_TOKEN;
  if (!token) fail("serve needs LINEAR_TOKEN. Set it to a Linear API key.");
  let team: Team;
  let minFree: number;
  try {
    // Before the lease: a runner with no team, or a bad one, takes no lease.
    team = teamFromEnv(process.env);
    minFree = minFreeFromEnv(process.env);
  } catch (err) {
    fail((err as Error).message);
  }
  // A team token must pass GET /token, with the team of its payload.
  try {
    await checkToken(process.env, client);
  } catch (err) {
    fail((err as Error).message);
  }

  let maxRuns: number | undefined;
  try {
    maxRuns = maxRunsFlag(values["max-runs"]);
  } catch (err) {
    fail((err as Error).message);
  }
  const [
    { query },
    { bundleRootFor },
    { createCheckout },
    { createDisk, PRUNE_SCRIPT },
    { sseChanges },
    { createGitHub },
    { readRunnerIdentity },
    { jevFromEnv },
    { publishCwdFromCheckout },
    { createLinear },
    { targetRepoLine },
    { runnerRepos },
    { createRunner, serveThenExit },
    { stackReportFromEnv },
    { stackSweepFromEnv },
    { createUnmatchedPaths },
    { createWorktrees, repoRoot },
  ] = await Promise.all([
    import("@anthropic-ai/claude-agent-sdk"),
    import("./bundle.ts"),
    import("./checkout.ts"),
    import("./disk.ts"),
    import("./events.ts"),
    import("./github.ts"),
    import("./identity.ts"),
    import("./jev.ts"),
    import("./publish-check.ts"),
    import("./linear.ts"),
    import("./makefile.ts"),
    import("./repos.ts"),
    import("./runner.ts"),
    import("./stack-report.ts"),
    import("./stacks.ts"),
    import("./unmatched-paths.ts"),
    import("./worktree.ts"),
  ]);
  // The runner settings of the team, from the store (ADR 0036). A team with no settings version gets the defaults.
  // Another failed read stops the start, as no lease does. The runner reads them again on each change.
  const settings = createTeamSettings({
    team,
    read: () => client.teams.settings(team),
    maxRuns,
    log: (message) => console.error(message),
  });
  try {
    for (const line of await settings.start()) console.error(line);
  } catch (err) {
    fail(`settings: the read of the settings of ${team} failed: ${(err as Error).message}`);
  }
  console.error(`team: ${team}. Each turn loads the instruction bundle of this team.`);

  // With a team token and no WATCHTOWER_REPO, the repo is the clone in WATCHTOWER_HOME of the repo of the origin of
  // WATCHTOWER_CHECKOUT. The start makes the clone when it is not there. A WATCHTOWER_HOME that is not absolute stops the start with one line.
  let repo: string;
  try {
    const cloned = await ensureTokenClone(process.env);
    if (cloned) console.error(cloned);
    repo = await repoRoot();
  } catch (err) {
    fail((err as Error).message);
  }
  // One line: the stack mode of the target repo, or the error of its Makefile (docs/target-repo.md).
  console.error(await targetRepoLine(repo));
  const prBase = process.env.WATCHTOWER_PR_BASE || "main";
  // The ref that a new worktree starts from. The check of the hold and full review paths reads the files of the same ref.
  const base = process.env.WATCHTOWER_BASE_REF || "origin/main";
  const worktrees = createWorktrees({
    repo,
    base,
    unmatchedPaths: createUnmatchedPaths({ repo, base, settings }),
  });
  // The sweep never stops the stack of the main checkout, or the stack of this cli, whose api the runner uses.
  // Its make down runs in a slot of the queue of make worktree.
  // The calls of the runner to the routes of one team send the team (ADR 0033).
  const teamApi = teamClient(client, team);
  const stacks = stackSweepFromEnv({ repo, checkout: cliCheckout(), client: teamApi, serial: worktrees.serial });
  // The report of the stacks only reads Docker, so it runs also with WATCHTOWER_STACK_CLEANUP=0 and in a worktree runner.
  // It sends the snapshot of the worktree stacks of the host also when the repo is the checkout of this cli.
  const stacksReport = stackReportFromEnv({ repo, checkout: cliCheckout(), client: teamApi });
  const runner = createRunner({
    client,
    team,
    query,
    linear: createLinear(token),
    linearToken: token,
    github: createGitHub(),
    worktrees,
    prBase,
    checkout: createCheckout({ repo, base: prBase }),
    // The prune script of the runner package (bin/prune), so a runner from the package can prune.
    disk: createDisk({ minFree, pruneScript: PRUNE_SCRIPT }),
    // Only the primary runner sweeps, and WATCHTOWER_STACK_CLEANUP=0 turns the sweep off.
    ...(stacks && { stacks }),
    stacksReport,
    // The runner report sends the repo of WATCHTOWER_REPO (ADR 0033).
    repos: await runnerRepos({ repo }),
    // The runner report sends the host and the code version of the runner.
    identity: await readRunnerIdentity(),
    settings,
    // The primary runner of each team publishes the releases of its team in its checkout (ADR 0033).
    publishCwd: publishCwdFromCheckout(cliCheckout()),
    jev: jevFromEnv(process.env),
    changes: sseChanges(api),
    pollMs: FALLBACK_POLL_MS,
    // One bundle root for the runners of this checkout, so that a runner that holds the lease removes the directories
    // of an earlier runner.
    bundleRoot: bundleRootFor(cliCheckout()),
  });
  const shutdown = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      shutdown.abort();
      void runner.stop();
    });
  }
  // A runner that lost the lease exits 1. A clean stop exits 0 after the release.
  await serveThenExit(runner, shutdown.signal);
}

// The supervisor runs the ops runs in the checkout of this cli, outside the runner and outside compose (ADR 0017).
// It needs no Linear token: the ops agent has only the ops tools.
async function supervise(): Promise<void> {
  // The same guard as the Makefile: a run of the runner never starts a second supervisor. Its ops commands
  // drop WATCHTOWER_RUN (commandEnv), so they could start a runner.
  if (process.env.WATCHTOWER_RUN) fail("supervise: WATCHTOWER_RUN is set: a run of the runner never starts a supervisor.");
  // The team of the supervisor (ADR 0033). As for serve, there is no default.
  let team: Team;
  try {
    team = teamFromEnv(process.env);
  } catch (err) {
    fail(`supervise: ${(err as Error).message}`);
  }
  const [{ query }, { createOps, spawnExec }, { patientClient, superviseFromEnv }, { repoRoot }] = await Promise.all([
    import("@anthropic-ai/claude-agent-sdk"),
    import("./ops.ts"),
    import("./supervisor.ts"),
    import("./worktree.ts"),
  ]);
  const checkout = cliCheckout();
  const shutdown = new AbortController();
  // The DIGEST of the runner package. The checkout of WT has none.
  const packageDigest = readPackageDigest();
  console.error(
    `supervisor: team ${team}, pid ${process.pid}, checkout ${checkout}, api ${api.baseUrl}, runner package ${packageDigest ?? "none"}`,
  );
  // Exits with SUPERVISOR_RESTART_EXIT after a runner run of a project, after an install of the package of the api in a
  // project, or after a run that changed the supervisor in the loop, else with 0.
  await superviseFromEnv(
    {
      client: patientClient(client, { signal: shutdown.signal }),
      probe: client,
      query,
      // A release of a project fetches in the repo of the runner, whose origin the runner reads (WT-1171).
      ops: createOps({ exec: spawnExec, cwd: checkout, releaseRepo: () => repoRoot() }),
      cwd: checkout,
      team,
      packageDigest,
    },
    shutdown,
  );
}

// make runner and make up drain the runner of the team before they stop it (WT-818). Exit 0: the restart goes on.
// A signal removes the record and exits with its code (SIGINT 130, SIGTERM 143, SIGHUP 129), also during the
// removal at the end of the drain: make stops, and the runner does not restart. The first signal sets the code. A
// later signal does not stop the removal: tsx relays the SIGINT of a terminal, so a Ctrl-C can come two times.
async function drain(): Promise<void> {
  let team: Team;
  try {
    team = teamFromEnv(process.env);
  } catch (err) {
    fail(`drain: ${(err as Error).message}`);
  }
  const pollMs = values["poll-ms"] === undefined ? DRAIN_POLL_MS : Number(values["poll-ms"]);
  if (!Number.isInteger(pollMs) || pollMs <= 0) fail("--poll-ms must be a whole number of 1 or more.");
  const abort = new AbortController();
  let code: number | null = null;
  for (const [name, exit] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
    ["SIGHUP", 129],
  ] as const) {
    process.on(name, () => {
      code ??= exit;
      abort.abort();
    });
  }
  const result = await drainRunner({
    client,
    team,
    opsRunId: null,
    pollMs,
    signal: abort.signal,
    say: (line) => console.log(`drain: ${line}`),
  });
  if (result.end === "aborted" || result.end === "stopped" || code !== null) {
    console.log("drain: no restart.");
    process.exit(code ?? 130);
  }
  process.exit(0);
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}
