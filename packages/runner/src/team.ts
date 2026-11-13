import { type Client, Team } from "@watchtower/contract";

// The Linear team of the runner (ADR 0033). Only this module reads it.
export const TEAM_ENV = "WATCHTOWER_TEAM";

// The team of WATCHTOWER_TEAM. Throws when it is not set, or is not a team key of the contract: a runner of no
// team, or of a wrong one, must not claim the runs of another team. make runner sets WT by default.
export function teamFromEnv(env: NodeJS.ProcessEnv): Team {
  const team = teamIfSet(env);
  if (team === undefined) throw new Error(`${TEAM_ENV} is not set. Set it to the key of the Linear team of the runner, for example WT.`);
  return team;
}

// The team of WATCHTOWER_TEAM, or undefined when it is not set or empty. Throws on a value that is not a team key.
export function teamIfSet(env: NodeJS.ProcessEnv): Team | undefined {
  const value = env[TEAM_ENV];
  if (!value) return undefined;
  const team = Team.safeParse(value);
  if (!team.success) throw new Error(`${TEAM_ENV} must be the key of a Linear team, such as WT, not ${JSON.stringify(value)}.`);
  return team.data;
}

// The client of the runner of the team: each call to a route that keeps one state for each team, or that gives the
// work of one team, sends the team (ADR 0033). The lease, the runner, checkout, disk and stacks reports, the claim,
// the wakeups, the run lists, the cursor, blockers and sync status of the issues, and the pending hints of the
// extractions and the sightings. The team of the runner replaces a team in the arguments. The other calls go to the client as they are.
export function teamClient(client: Client, team: Team): Client {
  const { runner, checkout, disk, stacks, runs, wakeups, issues, extractions, sightings } = client;
  return withCalls(client, {
    runner: withCalls(runner, {
      report: (input, options = {}) => client.runner.report(input, { ...options, team }),
      get: (options = {}) => client.runner.get({ ...options, team }),
      lease: (input, options = {}) => client.runner.lease(input, { ...options, team }),
      release: (input, options = {}) => client.runner.release(input, { ...options, team }),
    }),
    checkout: withCalls(checkout, {
      report: (input, options = {}) => client.checkout.report(input, { ...options, team }),
      get: (options = {}) => client.checkout.get({ ...options, team }),
    }),
    disk: withCalls(disk, {
      report: (input, options = {}) => client.disk.report(input, { ...options, team }),
      get: (options = {}) => client.disk.get({ ...options, team }),
    }),
    stacks: withCalls(stacks, {
      put: (input, options = {}) => client.stacks.put(input, { ...options, team }),
      get: (options = {}) => client.stacks.get({ ...options, team }),
    }),
    runs: withCalls(runs, {
      claim: (params = {}) => client.runs.claim({ ...params, team }),
      list: (params = {}) => client.runs.list({ ...params, team }),
      listReadable: (params = {}) => client.runs.listReadable({ ...params, team }),
    }),
    wakeups: withCalls(wakeups, {
      pending: (params = {}) => client.wakeups.pending({ ...params, team }),
    }),
    issues: withCalls(issues, {
      cursor: (options = {}) => client.issues.cursor({ ...options, team }),
      setBlockers: (blockings, options = {}) => client.issues.setBlockers(blockings, { ...options, team }),
      synced: (options = {}) => client.issues.synced({ ...options, team }),
      syncStatus: (options = {}) => client.issues.syncStatus({ ...options, team }),
    }),
    extractions: withCalls(extractions, {
      pendingHints: (question) => client.extractions.pendingHints(question, team),
    }),
    // The route has no team: the runner keeps the sightings of the issues of its team.
    sightings: withCalls(sightings, {
      pendingHints: async () => (await client.sightings.pendingHints()).filter((p) => p.issue.startsWith(`${team}-`)),
    }),
  });
}

// The object with the calls of calls in place of its own. The other members are read from the object at each
// call, so a test that changes a fake after the wrap still gets the change. A fake client of a test can have no
// object for a group of routes.
function withCalls<T extends object>(target: T | undefined, calls: Partial<T>): T {
  return new Proxy(target ?? ({} as T), {
    get: (t, key, receiver) => (Object.hasOwn(calls, key) ? calls[key as keyof T] : Reflect.get(t, key, receiver)),
  });
}

// The team whose runner records release checks, starts check runs and runs the publish check (ADR 0033): only a
// release of Watch Tower runs a check, and the WT runner works in the Watch Tower repo.
export const CHECKS_TEAM = "WT";

export function recordsChecks(team: Team): boolean {
  return team === CHECKS_TEAM;
}
