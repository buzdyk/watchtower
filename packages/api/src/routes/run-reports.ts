import { Hono } from "hono";
import {
  ActivityListQuery,
  CreateActivity,
  CreateAgentMessage,
  CreateReplyRound,
  CreateUsage,
  PutExchangeCommits,
  PutRelease,
  PutRunDocument,
  PutRunStack,
  Run,
  RUN_TURN_OF_OTHER_RUNNER,
  type Activity,
  type Exchange,
  type ExchangeLabel,
  type Message,
  type Release,
  type ReplyRound,
  type RunDocument,
  type UsageTotals,
} from "@watchtower/contract";
import { type Api } from "../db/index.ts";
import { runStacks } from "../db/schema.ts";
import { conflict, now, readBody, validate } from "../http.ts";
import { requireRun, withStack } from "../store/runs.ts";
import { ACTIVITY_RETENTION_DAYS, insertActivity, listRunActivity } from "./activity.ts";
import { listExchanges, putStoppedCommits } from "./exchanges.ts";
import { listLabels } from "./labels.ts";
import { insertMessage } from "./messages.ts";
import { ownerOf, requireWatchRun } from "./owner.ts";
import { finishRelease } from "./releases.ts";
import { addReplyRound } from "./reply-rounds.ts";
import { listRunDocuments, putRunDocument } from "./run-documents.ts";
import { insertUsage, runUsageTotals } from "./usage.ts";

export type RunReportOptions = {
  // The API lists an activity row for this many days, and deletes it after that.
  activityRetentionDays?: number;
};

// What the runner reports on a run (its stack, documents, messages, release, reply rounds, activity, usage and the
// commits of a stopped turn), and the reads of the records of the run. runRoutes mounts them.
export function runReportRoutes(db: Api, { activityRetentionDays = ACTIVITY_RETENTION_DAYS }: RunReportOptions = {}) {
  return new Hono()
    // The runner reports the stack of the worktree of the run (ADR 0010). The report replaces the last one.
    // The route takes a run id, never a project name. A run without a worktree has no stack: 409.
    .put("/:id/stack", async (c) => {
      const input = await readBody(c, PutRunStack);
      const row = await db.write(async (tx) => {
        const run = await requireRun(tx, c.req.param("id"));
        if (!run.worktree) throw conflict("the run has no worktree");
        const report = { ...input, reportedAt: now() };
        await tx
          .insert(runStacks)
          .values({ runId: run.id, ...report })
          .onConflictDoUpdate({ target: runStacks.runId, set: report });
        return withStack(tx, run);
      });
      return c.json(row satisfies Run);
    })
    // Record a Linear document that the run created or updated. See putRunDocument.
    .put("/:id/documents/:documentId", async (c) => {
      const input = await readBody(c, PutRunDocument);
      const row = await db.write((tx) => putRunDocument(tx, c.req.param("id"), c.req.param("documentId"), input));
      return c.json(row satisfies RunDocument);
    })
    .get("/:id/documents", async (c) => {
      const run = await requireRun(db, c.req.param("id"));
      return c.json((await listRunDocuments(db, run.id)) satisfies RunDocument[]);
    })
    // The text of the agent goes into the messages of the watch or the chat of the run.
    .post("/:id/messages", async (c) => {
      const input = await readBody(c, CreateAgentMessage);
      const row = await db.write(async (tx) => {
        const run = await requireRun(tx, c.req.param("id"));
        const { text, subagent, note } = input;
        return insertMessage(tx, { ...ownerOf(run), author: "agent", runId: run.id, text, subagent, note });
      });
      return c.json(row satisfies Message, 201);
    })
    // The supervisor reports the end of the release of a release ops run (ADR 0023).
    .put("/:id/release", async (c) => {
      const input = await readBody(c, PutRelease);
      const release = await db.write((tx) => finishRelease(tx, c.req.param("id"), input));
      return c.json(release satisfies Release);
    })
    // The draft replies of an answer run.
    .post("/:id/reply-rounds", async (c) => {
      const input = await readBody(c, CreateReplyRound);
      const round = await db.write(async (tx) =>
        addReplyRound(tx, requireWatchRun(await requireRun(tx, c.req.param("id")), "reply round"), input),
      );
      return c.json(round satisfies ReplyRound, 201);
    })
    // The runner records what the agent of the run does. A run in each status takes it: the runner can
    // send the last activity of a turn after the run ended.
    .post("/:id/activity", async (c) => {
      const input = await readBody(c, CreateActivity);
      const row = await db.write(async (tx) => {
        const run = await requireRun(tx, c.req.param("id"));
        return insertActivity(tx, run.id, input, activityRetentionDays);
      });
      return c.json(row satisfies Activity, 201);
    })
    // The runner records the usage of each Agent SDK query of the run. A run in each status takes it: the usage is a
    // fact of the query. The same key again is a retry: 200, and no new row.
    .post("/:id/usage", async (c) => {
      const input = await readBody(c, CreateUsage);
      const { added, usage } = await db.write(async (tx) => {
        const run = await requireRun(tx, c.req.param("id"));
        const added = await insertUsage(tx, run.id, input);
        return { added, usage: await runUsageTotals(tx, run.id) };
      });
      // The run has the key, so it has a row.
      return c.json(usage! satisfies UsageTotals, added ? 201 : 200);
    })
    .get("/:id/activity", async (c) => {
      const { limit } = validate(ActivityListQuery, c.req.query());
      const run = await requireRun(db, c.req.param("id"));
      return c.json((await listRunActivity(db, run.id, limit, activityRetentionDays)) satisfies Activity[]);
    })
    // The closed exchanges of the run, by seq. The open exchange of a turn that runs is not in the list.
    .get("/:id/exchanges", async (c) => {
      const run = await requireRun(db, c.req.param("id"));
      return c.json((await listExchanges(db, run.id)) satisfies Exchange[]);
    })
    // The labels of the exchanges of the run, by createdAt.
    .get("/:id/labels", async (c) => {
      const run = await requireRun(db, c.req.param("id"));
      return c.json((await listLabels(db, run.id)) satisfies ExchangeLabel[]);
    })
    // The runner of a stopped turn sends the commits of the exchange that the stop closed (putStoppedCommits). 409
    // RUN_TURN_OF_OTHER_RUNNER when the turn of the run is not of the runner, also when the stop cleared it.
    .put("/:id/exchange-commits", async (c) => {
      const { runner, commits } = await readBody(c, PutExchangeCommits);
      const exchange = await db.write(async (tx) => {
        const run = await requireRun(tx, c.req.param("id"));
        if (run.stoppedAt === null) throw conflict("the run is not stopped");
        if (run.turnRunner !== runner) throw conflict(RUN_TURN_OF_OTHER_RUNNER);
        return putStoppedCommits(tx, run, commits);
      });
      return c.json(exchange satisfies Exchange);
    });
}
