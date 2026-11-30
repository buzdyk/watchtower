import { and, asc, desc, eq, exists, isNotNull, or, sql } from "drizzle-orm";
import { Hono } from "hono";
import { ClaimQuery, CreateRun, Run, RunListQuery } from "@watchtower/contract";
import { type Api, first } from "../db/index.ts";
import { fields, runs, watches } from "../db/schema.ts";
import { now, readBody, teamQuery, validate } from "../http.ts";
import { requireRowTeam } from "../row-team.ts";
import { activeCheckRun, insertRun, ofClaimer, ofTeam, requireRun, requireRunFits, selectRuns, toRuns, withHead, withStack } from "../store/runs.ts";
import { issueOf, requireDevStatus, requireNotDone, requireOpenIssue, requireWatch } from "../store/watches.ts";
import { ACTIVITY_RETENTION_DAYS } from "./activity.ts";
import { runReportRoutes } from "./run-reports.ts";
import { runStatusRoutes } from "./run-status.ts";
import { runStopRoutes } from "./run-stops.ts";
import { startClaimTurn } from "./turns.ts";

export type RunRouteOptions = {
  // The API lists an activity row for this many days, and deletes it after that.
  activityRetentionDays?: number;
};

export function runRoutes(db: Api, { activityRetentionDays = ACTIVITY_RETENTION_DAYS }: RunRouteOptions = {}) {
  return new Hono()
    .post("/", async (c) => {
      const input = await readBody(c, CreateRun);
      // The checks of a done watch and of the kind come first, as in startRun. A dev run needs an issue in
      // DEV_STATUSES, and a scoping run an issue that is not closed in the store.
      const row = await db.write(async (tx) => {
        // A team token queues a run only on a watch of its team (docs/team-tokens.md).
        await requireRowTeam(c, tx, "watch", input.watchId);
        const watch = await requireWatch(tx, input.watchId);
        requireNotDone(watch);
        await requireRunFits(tx, watch, input.kind);
        if (input.kind === "dev") await requireDevStatus(tx, issueOf(watch));
        if (input.kind === "scoping") await requireOpenIssue(tx, issueOf(watch));
        return insertRun(tx, watch, input.kind, input.prompt, { baseSha: input.baseSha, fromSighting: false });
      });
      return c.json(row satisfies Run, 201);
    })
    // The runs, newest first. With an issue: each run on the issue, and each run whose watch is on the issue. With
    // a team: only the runs of the watches of the team.
    .get("/", async (c) => {
      const { issue, status, team } = validate(RunListQuery, teamQuery(c));
      const onIssue = (key: string) =>
        or(
          eq(runs.issue, key),
          exists(
            db
              .select({ id: watches.id })
              .from(watches)
              .where(and(eq(watches.id, runs.watchId), eq(watches.issue, key))),
          ),
        );
      const rows = await selectRuns(db)
        .where(and(issue ? onIssue(issue) : undefined, status ? eq(runs.status, status) : undefined, team ? ofTeam(team) : undefined))
        .orderBy(desc(runs.createdAt), desc(runs.seq));
      return c.json((await toRuns(db, rows)) satisfies Run[]);
    })
    // The write lock comes before the select of the oldest queued run, so two claims never get the same run.
    // The WHERE also checks that the run is still queued, as a second check on the claim. A held run waits for
    // its blockers: the claim skips it until the runner clears heldBy. A run held for an overlap of paths waits for the
    // open work that changes its paths: the claim skips it until the runner clears heldByPaths, apart from a forced run
    // (ADR 0042), and the claim of a forced run clears it. A queued check run waits while another
    // check run is running, waiting or interrupted: the check runs share the one test watch (ADR 0027). The claim
    // gives the turn to the runner of the query. Only a run of a watch of the team of the query (ADR 0033). The claim
    // clears the bundle version and the settings version of an earlier turn: the runner of the turn sets the versions
    // that it loads with a write of bundleVersionId and settingsVersionId alone (ADR 0034, ADR 0036). The forced runs
    // go first, the oldest force first, then the other runs, the oldest first. forced: only a forced run, for the forced
    // slot of the runner. chat: only a chat run (ADR 0038), which takes no slot of the runner. Without chat, the claim
    // gives no chat run. skipDev: no dev run that is not forced, while the team is at its limit of open PRs.
    .post("/claim", async (c) => {
      const { kind, runner = null, team, forced, chat, skipDev } = validate(ClaimQuery, teamQuery(c));
      const run = await db.write(async (tx) => {
        const at = now();
        const checkBusy = await activeCheckRun(tx);
        const oldest = await first(
          tx
            .select({ id: runs.id, statusAt: runs.statusAt })
            .from(runs)
            .where(
              and(
                eq(runs.status, "queued"),
                sql`${runs.heldBy} = '[]'::jsonb`,
                or(sql`${runs.heldByPaths} = '[]'::jsonb`, isNotNull(runs.forcedAt)),
                ofClaimer(kind),
                ofTeam(team),
                checkBusy ? sql`${runs.kind} is distinct from 'check'` : undefined,
                forced ? isNotNull(runs.forcedAt) : undefined,
                chat ? eq(runs.kind, "chat") : sql`${runs.kind} is distinct from 'chat'`,
                skipDev ? sql`(${runs.kind} is distinct from 'dev' or ${runs.forcedAt} is not null)` : undefined,
              ),
            )
            .orderBy(sql`${runs.forcedAt} asc nulls last`, asc(runs.createdAt), asc(runs.seq))
            .limit(1),
        );
        if (!oldest) return undefined;
        const [row] = await tx
          .update(runs)
          .set({ status: "running", claimedAt: at, updatedAt: at, statusAt: at, turnWakeupId: null, turnRunner: runner, bundleVersionId: null, settingsVersionId: null, heldByPaths: [] })
          .where(and(eq(runs.id, oldest.id), eq(runs.status, "queued")))
          .returning(fields(runs));
        if (!row) return undefined;
        // startClaimTurn reads the statusAt from before the claim: a later turn with no cut wakeup waits from the time the
        // run went back to the queue.
        const exchangeHead = await startClaimTurn(tx, { ...row, statusAt: oldest.statusAt }, at);
        return withStack(tx, withHead(row, exchangeHead));
      });
      if (!run) return c.body(null, 204);
      return c.json(run satisfies Run);
    })
    .get("/:id", async (c) => c.json((await withStack(db, await requireRun(db, c.req.param("id")))) satisfies Run))
    // The writes of the status, the stops and the reports of the runner are route groups in their own files.
    .route("/", runStatusRoutes(db))
    .route("/", runStopRoutes(db))
    .route("/", runReportRoutes(db, { activityRetentionDays }));
}
