import { type Client, Team } from "@watchtower/contract";
import { TOKEN_ENV, tokenPayload } from "./token.ts";

// The Watch Tower team of the runner and of the supervisor (ADR 0033). Only this module reads it. The Linear team of the
// team is linear_team of its settings.
export const TEAM_ENV = "WATCHTOWER_TEAM";

// The team of WATCHTOWER_TEAM, else the team of the team token of WATCHTOWER_TOKEN. Throws when neither
// gives one, or on a value that is not a team key of the contract: a runner of no team, or of a wrong one, must not
// claim the runs of another team.
export function teamFromEnv(env: NodeJS.ProcessEnv): Team {
  const team = teamIfSet(env);
  if (team === undefined) {
    throw new Error(
      `${TEAM_ENV} is not set, and ${TOKEN_ENV} is not a team token. Set ${TEAM_ENV} to the team key of the runner, for example WT.`,
    );
  }
  return team;
}

// The team of WATCHTOWER_TEAM, else the team of the team token of WATCHTOWER_TOKEN, else undefined. An empty value is
// not set. Throws on a value that is not a team key, and when WATCHTOWER_TEAM is not the team of the team token.
export function teamIfSet(env: NodeJS.ProcessEnv): Team | undefined {
  const value = env[TEAM_ENV];
  const token = tokenPayload(env);
  if (!value) return token?.team;
  const team = Team.safeParse(value);
  if (!team.success) throw new Error(`${TEAM_ENV} must be a team key, such as WT, not ${JSON.stringify(value)}.`);
  if (token && token.team !== team.data) {
    throw new Error(`${TEAM_ENV} is ${team.data}, but ${TOKEN_ENV} is a team token of team ${token.team}.`);
  }
  return team.data;
}

// The calls of the client that take a team: the routes that keep one state for each team, or that give the work of
// one team. The api gives 400 for a call with no team (WT-794).
type TeamCalls = {
  runner: "report" | "get" | "lease" | "release" | "drain" | "endDrain";
  supervisor: "report";
  checkout: "report" | "get";
  disk: "report" | "get";
  stacks: "put" | "get";
  runs: "claim" | "list" | "listReadable";
  // The team of a watch on an issue that the store has no row of (WT-1076).
  watches: "create";
  wakeups: "pending";
  issues: "cursor" | "setBlockers" | "synced" | "syncStatus";
  extractions: "pendingHints";
  // The team of the sighting, not the prefix of its key (WT-1076).
  sightings: "pendingHints";
  chats: "pendingTitles";
  // The publish check and the merged-PR poll of the runner of WT. With no team, the api gives the rows of each team
  // (WT-1170).
  releases: "unpublished";
  checks: "waiting";
};

// The call with no team in its last argument: the client of the team sends it.
type NoTeam<F> = F extends (...args: [...infer Head, infer Last]) => infer R
  ? [Last] extends [Team]
    ? (...args: [...Head, Team?]) => R
    : Last extends { team?: Team }
      ? (...args: [...Head, (Omit<Last, "team"> & { team?: Team })?]) => R
      : F
  : F;

// The call M of the group G, with no team.
type TeamCall<G extends keyof TeamCalls, M> = M extends keyof Client[G] ? NoTeam<Client[G][M]> : never;

// A client whose calls of TeamCalls take no team. teamClient gives it.
export type TeamClient = Omit<Client, keyof TeamCalls> & {
  [G in keyof TeamCalls]: Omit<Client[G], TeamCalls[G]> & { [M in TeamCalls[G]]: TeamCall<G, M> };
};

// The client of the runner or the supervisor of the team: each call to a route that keeps one state for each team, or that gives the
// work of one team, sends the team (ADR 0033). The team of the client replaces a team in the arguments.
export function teamClient(client: Client, team: Team): TeamClient {
  const calls: { [G in keyof TeamCalls]: { [M in TeamCalls[G]]: TeamCall<G, M> } } = {
    runner: {
      report: (input, options = {}) => client.runner.report(input, { ...options, team }),
      get: (options = {}) => client.runner.get({ ...options, team }),
      lease: (input, options = {}) => client.runner.lease(input, { ...options, team }),
      release: (input, options = {}) => client.runner.release(input, { ...options, team }),
      drain: (input, options = {}) => client.runner.drain(input, { ...options, team }),
      endDrain: (options = {}) => client.runner.endDrain({ ...options, team }),
    },
    supervisor: {
      report: (input, options = {}) => client.supervisor.report(input, { ...options, team }),
    },
    checkout: {
      report: (input, options = {}) => client.checkout.report(input, { ...options, team }),
      get: (options = {}) => client.checkout.get({ ...options, team }),
    },
    disk: {
      report: (input, options = {}) => client.disk.report(input, { ...options, team }),
      get: (options = {}) => client.disk.get({ ...options, team }),
    },
    stacks: {
      put: (input, options = {}) => client.stacks.put(input, { ...options, team }),
      get: (options = {}) => client.stacks.get({ ...options, team }),
    },
    runs: {
      claim: (params = {}) => client.runs.claim({ ...params, team }),
      list: (params = {}) => client.runs.list({ ...params, team }),
      listReadable: (params = {}) => client.runs.listReadable({ ...params, team }),
    },
    watches: {
      create: (input, options = {}) => client.watches.create(input, { ...options, team }),
    },
    wakeups: {
      pending: (params = {}) => client.wakeups.pending({ ...params, team }),
    },
    issues: {
      cursor: (options = {}) => client.issues.cursor({ ...options, team }),
      setBlockers: (blockings, options = {}) => client.issues.setBlockers(blockings, { ...options, team }),
      synced: (options = {}) => client.issues.synced({ ...options, team }),
      syncStatus: (options = {}) => client.issues.syncStatus({ ...options, team }),
    },
    extractions: {
      pendingHints: (question) => client.extractions.pendingHints(question, team),
    },
    sightings: {
      pendingHints: (options = {}) => client.sightings.pendingHints({ ...options, team }),
    },
    chats: {
      pendingTitles: (params = {}) => client.chats.pendingTitles({ ...params, team }),
    },
    releases: {
      unpublished: (params = {}) => client.releases.unpublished({ ...params, team }),
    },
    checks: {
      waiting: (params = {}) => client.checks.waiting({ ...params, team }),
    },
  };
  const groups = Object.fromEntries(
    Object.entries(calls).map(([group, own]) => [group, withCalls(client[group as keyof TeamCalls], own)]),
  );
  return withCalls(client, groups) as unknown as TeamClient;
}

// The object with the calls of calls in place of its own. The other members are read from the object at each
// call. A client with no object for a group of routes gets an empty one.
function withCalls<T extends object, C extends object>(target: T | undefined, calls: C): Omit<T, keyof C> & C {
  return new Proxy(target ?? ({} as T), {
    get: (t, key, receiver) => (Object.hasOwn(calls, key) ? calls[key as keyof C] : Reflect.get(t, key, receiver)),
  }) as unknown as Omit<T, keyof C> & C;
}

// The team whose runner records release checks, starts check runs and runs the publish check (ADR 0033): only a
// release of Watch Tower runs a check, and the WT runner works in the Watch Tower repo.
export const CHECKS_TEAM = "WT";

export function isChecksTeam(team: Team): boolean {
  return team === CHECKS_TEAM;
}
