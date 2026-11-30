import { z } from "zod";
import { Id, INT4_MAX, Team, Timestamp } from "./base.ts";
import { RunKind } from "./runs.ts";

// --- Runner ------------------------------------------------------------------

// The first sentence of the reason of each contract stop of a runner. isContractStop tells a contract stop from the
// other claim stops by it.
export const CONTRACT_STOP_LEAD = "The contract of this runner is not the contract of the api.";

export const isContractStop = (stop: { reason: string } | null | undefined): boolean =>
  !!stop && stop.reason.startsWith(CONTRACT_STOP_LEAD);

// The claim of the runner stopped. The causes: a claimed run had no readable ID, so the runner could not
// fail it, or the claim response body could not be read, or the contract of the runner is not the
// contract of the api (GET /health). A claim of an unreadable run sets one more run running until the
// stale check interrupts it (WT-217), so the runner waits before it claims again. Queued runs wait until then.
export const ClaimStop = z.object({
  // The error of the claim that stopped it.
  reason: z.string().min(1),
  // The first stop of this series, by the clock of the runner. A retry that stops again keeps it.
  since: Timestamp,
  // When the runner claims again, by the clock of the runner.
  retryAt: Timestamp,
});

// The runner is paused at a Claude usage limit: it claims no run and resumes no run until resetsAt.
// Publishes and filings go on.
export const UsageLimit = z.object({
  // The start of the pause: the time of the oldest pending usage-limit wakeup, or of the limit that this
  // runner hit.
  since: Timestamp,
  // The end of the pause: the latest dueAt of the pending usage-limit wakeups, or the end of a limit that
  // this runner hit and could not store.
  resetsAt: Timestamp,
  // The rateLimitType of the Agent SDK, for example five_hour or seven_day. Null when the runner does not
  // know it, for example after a restart.
  limit: z.string().min(1).nullable(),
});

// The agent turns of the runner. active counts the turns of the watch runs, also those in the forced slot, so it can be
// over maxRuns. chats counts the turns of the chat runs (ADR 0038): they take no slot of maxRuns.
export const RunnerSlots = z.object({
  maxRuns: z.number().int().min(0),
  active: z.number().int().min(0),
  forced: z.number().int().min(0),
  chats: z.number().int().min(0).default(0),
});

// The code version of the runner: the 40-hex commit of its git checkout, and the 64-hex DIGEST of its runner package.
// Null when the runner has none.
export const RunnerCode = z.object({
  commit: z.string().regex(/^[0-9a-f]{40}$/).nullable(),
  digest: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
});

// The open PRs of the team, and the limit of max_open_prs. An open PR is a PR that is not merged and not closed, or
// a dev run that runs or is interrupted and has no PR yet. At count >= limit, the runner claims no dev run that is not forced.
export const OpenPrs = z.object({
  count: z.number().int().min(0).max(INT4_MAX),
  limit: z.number().int().min(1).max(INT4_MAX),
});

// True when the team is at its limit of open PRs: the claim skips each dev run that is not forced.
export const atPrLimit = (open: { count: number; limit: number } | null | undefined): boolean =>
  !!open && open.count >= open.limit;

// Why a dev run waits at the limit, as the log of the runner and the web app give it: "3 open PRs, the limit is 3".
export const prLimitReason = ({ count, limit }: { count: number; limit: number }): string =>
  `${count} open ${count === 1 ? "PR" : "PRs"}, the limit is ${limit}`;

// The state of the target repo of the runner (docs/target-repo.md). mode: the stack mode of its Makefile, or unreadable
// when the Makefile does not read. missing: the missing targets of a partial set, else []. error: the masked error of
// the read of an unreadable Makefile, else null.
export const TARGET_REPO_MODES = ["stack", "no-stack", "partial", "unreadable"] as const;
export const TargetRepo = z.object({
  mode: z.enum(TARGET_REPO_MODES),
  missing: z.array(z.enum(["worktree", "up", "down"])),
  error: z.string().max(2000).nullable(),
  // The last make worktree of this runner process that exited non-zero on a ready worktree of BRANCH: a target repo
  // exits 0 there. error: the masked stderr of make. Null until such a failure, and after a later make worktree on a
  // ready worktree exits 0.
  worktreeFailure: z
    .object({ at: Timestamp, runId: Id, name: z.string(), branch: z.string(), path: z.string(), error: z.string().max(2000) })
    .nullable(),
  // The entries of merge_hold_paths and full_review_paths of the current settings that match no file of the base ref of
  // the runner (WATCHTOWER_BASE_REF, else origin/main), by globRegex as the merge check matches them. Null when the git
  // call fails, and from an older runner.
  unmatchedPaths: z
    .object({
      // The id of the settings version of the check, null for the defaults of a team with no version.
      settingsVersionId: Id.nullable(),
      // The entries that match no file, in the order of the list.
      mergeHoldPaths: z.array(z.string()),
      fullReviewPaths: z.array(z.string()),
    })
    .nullable()
    .default(null),
});

// The check of the Linear team of the runner with LINEAR_TOKEN. key: the Linear team key that the runner checks: the
// linear_team of the settings, else the team of the runner. problem: null when the token reads the team. team: Linear
// has no team with the key, or the token cannot read it (Linear gives the same answer for both). token: Linear refuses
// the token, or the workspace is over a limit of its plan. checkedAt: the time of the last answer of Linear when the
// runner sent the report.
export const LinearCheck = z.object({
  key: Team,
  problem: z.enum(["token", "team"]).nullable(),
  checkedAt: Timestamp,
});

export const ReportRunner = z.object({
  // Null when the runner claims runs.
  claimStop: ClaimStop.nullable(),
  // Null when the runner is not paused at a usage limit.
  usageLimit: UsageLimit.nullable(),
  // The GitHub repo of the runner, owner/name. Null when the runner does not send it.
  repo: z
    .string()
    .regex(/^[^/\s]+\/[^/\s]+$/)
    .nullable()
    .default(null),
  // The CONTRACT_VERSION of the runner. Null when the runner does not send it.
  contract: z.string().min(1).nullable().default(null),
  // The agent turns of the runner: max_runs, the active turns, and the active turns in the forced slot. Null from a
  // runner that does not send it.
  slots: RunnerSlots.nullable().default(null),
  // The host of the runner: WATCHTOWER_HOST, else the hostname. Null from a runner that does not send it.
  host: z.string().min(1).max(200).nullable().default(null),
  // The code that runs: the commit of the checkout of the runner code (WT, make runner), or the DIGEST of the runner
  // package (project devcontainer). One of them, or both null. Null from a runner that does not send it.
  code: RunnerCode.nullable().default(null),
  // The ID of the runner process (TakeLease.runner). The API rejects the report with 409 while another runner holds
  // a lease that did not expire. Null from a runner that does not send it: the API does not check the lease.
  runner: z.uuid().nullable().default(null),
  // The open PRs of the team and the limit of max_open_prs. Null when the team has no limit, when the runner has no
  // count yet, or from a runner that does not send it.
  openPrs: OpenPrs.nullable().default(null),
  // The state of the target repo: the mode of its Makefile and the last make worktree that broke the contract. Null
  // from a runner that does not send it.
  targetRepo: TargetRepo.nullable().default(null),
  // The check of the Linear team with LINEAR_TOKEN. Null from a runner that does not send it, and before the first
  // answer of Linear.
  linear: LinearCheck.nullable().default(null),
});

// The API sets reportedAt with its own clock. The stored report does not keep the runner.
export const RunnerReport = ReportRunner.omit({ runner: true }).extend({ reportedAt: Timestamp });

// The runner lease: one runner process works at a time. A runner works only while it holds the lease.
// The holder renews it on each tick of its serve loop. A runner that a SIGKILL stopped holds it until
// expiresAt (WT-436).
export const LEASE_TTL_MS = 60_000;

// The longest time between two renews of the lease that a runner holds. It is well below LEASE_TTL_MS, so that the
// lease stays when some renews in a row fail or time out.
export const LEASE_RENEW_MS = 10_000;

// A time between two lease writes of the runner of a team above this is a gap of its heartbeat (Health).
export const HEARTBEAT_GAP_MS = 3 * LEASE_RENEW_MS;

export const TakeLease = z.object({
  // A new UUID for each runner process.
  runner: z.uuid(),
  pid: z.number().int().positive().max(INT4_MAX),
});

export const ReleaseLease = TakeLease.pick({ runner: true });

// The holder of the lease. The API sets expiresAt with its own clock: the time of the take plus LEASE_TTL_MS.
export const RunnerLease = TakeLease.extend({ expiresAt: Timestamp });

// The drain before a restart of the runner (WT-818): the runner that the record names claims no run and resumes no
// run while the record exists and its until has not passed. It asks each running run to stop at a safe point
// (WT-847), and a turn that runs longer than the cap is cut by the restart. The caller removes the record, and the write that ends
// the ops run of the record removes it.
export const DRAIN_MS = 20 * 60_000;

// The body of PUT /runner/drain. opsRunId: the active ops run of the team that drains, or null for make runner or make
// up in a console. runner: TakeLease.runner of the runner to drain.
export const StartDrain = z.object({ opsRunId: z.uuid().nullable(), runner: z.uuid() });

// The API sets since with its own clock, and until to since plus DRAIN_MS. stopAt: the time, by the clock of the API,
// when a person pressed Stop on the drain line of the Ops page (POST /runner/drain/stop). Null until then. The drain of
// the ops run then ends and the restart does not run (WT-997).
export const RunnerDrain = StartDrain.extend({ since: Timestamp, until: Timestamp, stopAt: Timestamp.nullable().default(null) });

// The query of DELETE /runner/drain. since: RunnerDrain.since of the record that the caller wrote. With since, only
// that record goes: a late end of an older drain does not remove a newer record. With no since, any record goes.
export const EndDrainQuery = z.object({ since: Timestamp.optional(), team: Team });

// The query of POST /runner/drain/stop. since: RunnerDrain.since of the record to stop.
export const StopDrainQuery = z.object({ since: Timestamp, team: Team });

// The runner of one team (ADR 0033). report: null before the first report of the team. The runner reports when it
// starts and when its claim stops or starts again. lease: the holder of the runner lease of the team, also when it
// expired. Null when no runner holds it. drain: the drain record of the team, null when it has none or after until.
export const RunnerState = z.object({
  team: Team,
  report: RunnerReport.nullable(),
  lease: RunnerLease.nullable(),
  drain: RunnerDrain.nullable(),
  // The last heartbeat of the runner of the team: the API sets it with its own clock at each take or renew of the lease
  // that holds (PUT /runner/lease 200). The release keeps it. Null before the first take, and from an older api that
  // does not send it.
  heartbeatAt: Timestamp.nullable().default(null),
});

// A runner of another team on GET /runners with a team token: only its team key. Strict: a row with other keys is
// not a RunnerTeam.
export const RunnerTeam = z.object({ team: Team }).strict();

// GET /runners, in the order of team. The global token: RunnerState for each team. A team token: RunnerState for its
// team, RunnerTeam for each other team. RunnerTeam is strict, so a row with more keys than the team that is not a
// valid RunnerState fails the parse: the parse does not change it into a RunnerTeam.
export const RunnerList = z.array(z.union([RunnerState, RunnerTeam]));

// True for a whole RunnerState, false for a RunnerTeam of GET /runners.
export const isRunnerState = (row: RunnerState | RunnerTeam): row is RunnerState => "report" in row;

// The query of GET /teams/:team/health. since: the start of the window of the restarts and the heartbeat gaps. The
// api gives now - 24 h when the query has none.
export const HealthQuery = z.object({ since: Timestamp.optional() });

// The live state of the runner of a team (WT-957). slots: maxRuns and forced of the last runner report, else null, the
// running and the queued runs by kind, and oldestQueuedAt: the oldest statusAt of a queued run that is not ops, that no
// blocker holds, that no overlap of paths holds unless it is forced (ADR 0042), and that waits for no check run, else
// null. failedLastHour: one group for each error, IDs, SHAs and
// numbers as a placeholder, newest first. restarts and heartbeatGaps: since the start, newest first. A gap with to
// null is open: the last heartbeat is more than HEARTBEAT_GAP_MS ago. It comes first, and it can start before since.
export const Health = z.object({
  slots: z.object({
    maxRuns: z.number().int().nonnegative().nullable(),
    forced: z.number().int().nonnegative().nullable(),
    active: z.record(RunKind, z.number().int().nonnegative()),
    queued: z.record(RunKind, z.number().int().nonnegative()),
    oldestQueuedAt: Timestamp.nullable(),
  }),
  failedLastHour: z.array(z.object({ error: z.string(), count: z.number().int().positive(), runIds: z.array(Id) })),
  restarts: z.array(z.object({ at: Timestamp, runner: z.string(), pid: z.number().int().nullable() })),
  heartbeatGaps: z.array(z.object({ from: Timestamp, to: Timestamp.nullable() })),
});

// The contract version of GET /health: 64 hex characters.
export const ContractVersion = z.string().regex(/^[0-9a-f]{64}$/, "a contract version: 64 hex characters");

// The query of GET /runner-package (ADR 0033, Runner package): the contract version of the package. The api serves
// only the package of its own contract, as gzip tar. watchtower install of the runner package reads it.
export const RunnerPackageQuery = z.object({ contract: ContractVersion });

export type OpenPrs = z.infer<typeof OpenPrs>;
export type ClaimStop = z.infer<typeof ClaimStop>;
export type UsageLimit = z.infer<typeof UsageLimit>;
export type ReportRunner = z.input<typeof ReportRunner>;
export type RunnerSlots = z.infer<typeof RunnerSlots>;
export type RunnerCode = z.infer<typeof RunnerCode>;
export type TargetRepo = z.infer<typeof TargetRepo>;
export type UnmatchedPaths = NonNullable<TargetRepo["unmatchedPaths"]>;
export type LinearCheck = z.infer<typeof LinearCheck>;
export type RunnerReport = z.infer<typeof RunnerReport>;
export type RunnerState = z.infer<typeof RunnerState>;
export type RunnerTeam = z.infer<typeof RunnerTeam>;
export type RunnerList = z.infer<typeof RunnerList>;
export type Health = z.infer<typeof Health>;
export type HealthQuery = z.infer<typeof HealthQuery>;
export type TakeLease = z.infer<typeof TakeLease>;
export type ReleaseLease = z.infer<typeof ReleaseLease>;
export type RunnerLease = z.infer<typeof RunnerLease>;
export type StartDrain = z.infer<typeof StartDrain>;
export type EndDrainQuery = z.input<typeof EndDrainQuery>;
export type StopDrainQuery = z.input<typeof StopDrainQuery>;
export type RunnerDrain = z.infer<typeof RunnerDrain>;
// The result of a take. held: false when another runner holds the lease and it did not expire: lease is
// that holder.
export type LeaseResult = { held: boolean; lease: RunnerLease };
