import type { Team } from "@watchtower/contract";
import type { GitHubPort } from "./github.ts";
import type { LinearPort } from "./linear.ts";
import type { TeamClient } from "./team.ts";

// The stop of the work of the runner. The work reads it after each await.
export type Lifecycle = {
  // True after stop() of the runner.
  stopped: () => boolean;
  // True after the abort deadline of the lease, or after a lost lease: the runner sends no report and claims no run.
  leaseGone: () => boolean;
  // True after the abort deadline of the lease.
  leaseLapsed: () => boolean;
};

// The deps that the factories of the runner share. runner.ts builds it once. Each factory takes the part that it uses
// (Pick<RunnerContext, ...>), and its own deps as a second argument.
export type RunnerContext = {
  // The client of the team of the runner (teamClient).
  client: TeamClient;
  // The Watch Tower team of the runner (ADR 0033).
  team: Team;
  linear: LinearPort;
  github: GitHubPort;
  // The primary checkout: a chat, a check run and a scoping run work there, and git and gh of the runner run there.
  root: string;
  // The branch that dev PRs go into.
  prBase: string;
  // The runner env. Agents get it without the secrets.
  env: NodeJS.ProcessEnv;
  // The ID of this runner process.
  runner: string;
  // The time in milliseconds, as Date.now gives it.
  now: () => number;
  log: (message: string) => void;
  lifecycle: Lifecycle;
};
