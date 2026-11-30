import { z } from "zod";
import { INT4_MAX, Team, Timestamp } from "./base.ts";
import { OpsAction } from "./handoff.ts";
import { Run } from "./runs.ts";

// --- Ops ---------------------------------------------------------------------

// The query of POST /runs/claim and GET /wakeups. kind=ops: only ops runs and their wakeups, for the
// supervisor. Without kind: no ops run and no wakeup of an ops run, for the runner. runner: the process that
// claims, as in UpdateRun. The claimed run gets its turn. GET /wakeups does not read it. team: only the runs of the
// watches of the team, and their wakeups (ADR 0033). A file-extraction wakeup goes by the team of its extraction,
// not of its watch. The query must have the team. forced: only a forced run (Run.forcedAt), for the forced slot of
// the runner. Without it, the claim gives the forced runs first. GET /wakeups does not read it. The query string
// carries it as forced=true. chat: only a run of kind chat (ADR 0038), for the chat claim of the runner: a chat run
// takes no slot of maxRuns. Without it, the claim gives no chat run. GET /wakeups does not read it. The query string
// carries it as chat=true.
export const ClaimQuery = z.object({
  kind: z.literal("ops").optional(),
  runner: z.uuid().optional(),
  team: Team,
  forced: z
    .union([z.literal(true), z.literal("true")])
    .transform(() => true as const)
    .optional(),
  chat: z
    .union([z.literal(true), z.literal("true")])
    .transform(() => true as const)
    .optional(),
  // skipDev: no dev run that is not forced. The runner sends it while the team is at its limit of open PRs.
  skipDev: z
    .union([z.literal(true), z.literal("true")])
    .transform(() => true as const)
    .optional(),
});

// The body of POST /ops: the action and the team of the ops run (ADR 0033). The API gives
// 400 for pull, up and release of a team other than WT. It also gives 400 for a team other than WT with no current
// supervisor report: only a supervisor claims an ops run. Strict: any other field gives 400.
export const StartOps = z.object({ action: OpsAction, team: Team }).strict();

// The body of PUT /supervisor.
export const PutSupervisor = z.object({ pid: z.number().int().positive().max(INT4_MAX) }).strict();

// The supervisor reports each minute (ADR 0017). A report older than this is not current: the supervisor stopped.
export const SUPERVISOR_STALE_MS = 2 * 60_000;

// The last report of the supervisor of a team. The API sets reportedAt with its own clock.
export const SupervisorReport = PutSupervisor.extend({ reportedAt: Timestamp });

export const OpsState = z.object({
  // Null before the first report of the supervisor of the team.
  supervisor: SupervisorReport.nullable(),
  // The newest ops run of the team for each action. Null when the action has no run.
  last: z.record(OpsAction, Run.nullable()),
});

export type ClaimQuery = z.input<typeof ClaimQuery>;
export type StartOps = z.input<typeof StartOps>;
export type PutSupervisor = z.input<typeof PutSupervisor>;
export type SupervisorReport = z.infer<typeof SupervisorReport>;
export type OpsState = z.infer<typeof OpsState>;
