import { randomUUID } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import { AnswerQuestion, CreateQuestion, EscalateQuestion, Question, QuestionsQuery, RecordDecision, type Team, UpdateQuestion } from "@watchtower/contract";
import { type Api, first, type Reader } from "../db/index.ts";
import { chats, fields, questions, type Row as StoredRow, runs, watches } from "../db/schema.ts";
import { conflict, HttpError, notFound, now, readBody, teamQuery, validate } from "../http.ts";
import { requireRowTeam, requireRunTeam } from "../row-team.ts";
import { writerOf } from "../writer.ts";
import { ownedByTeam, requireWatchRun } from "./owner.ts";
import { questionWaits } from "./question-waits.ts";
import { requireNotStopped, requireRun } from "../store/runs.ts";
import { addWakeup } from "./wakeups.ts";
import { reopenForRun, requireWatch } from "../store/watches.ts";

// The watch or the chat comes from the run: a question in a watch without an issue links to its watch. A question of
// a chat is a record from before ADR 0038. waits comes from the run and the watch (questionWaits). The team is the team
// of the watch or of the chat of the run.
type Row = StoredRow<typeof questions> & { watchId: string | null; chatId: string | null; team: Team; waits: boolean };

const selectQuestions = (store: Reader) =>
  store
    .select({
      ...fields(questions),
      watchId: runs.watchId,
      chatId: runs.chatId,
      team: sql<Team>`coalesce(${watches.team}, ${chats.team})`,
      waits: questionWaits,
    })
    .from(questions)
    .innerJoin(runs, eq(runs.id, questions.runId))
    .leftJoin(watches, eq(watches.id, runs.watchId))
    .leftJoin(chats, eq(chats.id, runs.chatId));

function toQuestion({ answerOptionKey, answerText, answeredBy, answeredVia, answeredAt, toolCallId: _t, ...row }: Row): Question {
  const answer =
    answeredBy !== null && answeredAt !== null
      ? { optionKey: answerOptionKey, text: answerText, answeredBy, answeredAt, via: answeredVia }
      : null;
  return { ...row, answer };
}

// The issue of the watch of the run, or null for a watch without an issue. The input has no issue: the
// contract drops an issue that an old client sends.
async function watchIssue(store: Reader, run: { watchId: string }): Promise<string | null> {
  return (await requireWatch(store, run.watchId)).issue;
}

async function requireQuestion(store: Reader, id: string): Promise<Row> {
  const row = await first(selectQuestions(store).where(eq(questions.id, id)).limit(1));
  if (!row) throw notFound("question");
  return row;
}

// The row of an earlier call with the same tool call ID. The agent sends a tool call again when
// the response was lost, and that call must not make a second row.
async function sentBefore(store: Reader, toolCallId: string | undefined): Promise<Row | undefined> {
  if (toolCallId === undefined) return undefined;
  return first(selectQuestions(store).where(eq(questions.toolCallId, toolCallId)).limit(1));
}

export function questionRoutes(db: Api) {
  return new Hono()
    .post("/", async (c) => {
      const input = await readBody(c, CreateQuestion);
      const { row, repeat } = await db.write(async (tx) => {
        await requireRunTeam(c, tx, input.runId);
        const before = await sentBefore(tx, input.toolCallId);
        if (before) {
          await requireRowTeam(c, tx, "question", before.id);
          return { row: before, repeat: true };
        }
        const at = now();
        // The person is in the chat, so a chat run asks in its reply (ADR 0038).
        const run = requireWatchRun(await requireRun(tx, input.runId), "question");
        // A stopped run gets no answer: its question would reopen the watch and block Mark done with no run to read
        // the answer.
        requireNotStopped(run);
        const issue = await watchIssue(tx, run);
        // The run status stays: the agent asks during a turn, and the runner sets the run waiting after the turn.
        // Until then an answer's change to running gets 409, and no second turn starts on the session.
        await reopenForRun(tx, run);
        const [inserted] = await tx
          .insert(questions)
          .values({ id: randomUUID(), ...input, issue, status: "open", createdAt: at })
          .returning({ id: questions.id });
        return { row: await requireQuestion(tx, inserted!.id), repeat: false };
      });
      return c.json(toQuestion(row), repeat ? 200 : 201);
    })
    // The run goes on, so its status stays and no wakeup is made.
    .post("/decisions", async (c) => {
      const { pick, reason, ...input } = await readBody(c, RecordDecision);
      const { row, repeat } = await db.write(async (tx) => {
        await requireRunTeam(c, tx, input.runId);
        const before = await sentBefore(tx, input.toolCallId);
        if (before) {
          await requireRowTeam(c, tx, "question", before.id);
          return { row: before, repeat: true };
        }
        const run = requireWatchRun(await requireRun(tx, input.runId), "decision");
        const issue = await watchIssue(tx, run);
        const at = now();
        const [inserted] = await tx
          .insert(questions)
          .values({
            id: randomUUID(),
            ...input,
            issue,
            recommendation: pick,
            status: "answered",
            answerOptionKey: pick,
            answerText: reason,
            answeredBy: "agent",
            answeredAt: at,
            createdAt: at,
          })
          .returning({ id: questions.id });
        return { row: await requireQuestion(tx, inserted!.id), repeat: false };
      });
      return c.json(toQuestion(row), repeat ? 200 : 201);
    })
    .get("/", async (c) => {
      const { status, issue, runId, owner, waits, team } = validate(QuestionsQuery, teamQuery(c));
      const rows = await selectQuestions(db)
        .where(
          and(
            status ? eq(questions.status, status) : undefined,
            issue ? eq(questions.issue, issue) : undefined,
            runId ? eq(questions.runId, runId) : undefined,
            owner ? eq(questions.owner, owner) : undefined,
            waits ? questionWaits : undefined,
            team ? ownedByTeam(runs, team) : undefined,
          ),
        )
        .orderBy(desc(questions.createdAt), desc(questions.seq));
      return c.json(rows.map(toQuestion));
    })
    .get("/:id", async (c) => c.json(toQuestion(await requireQuestion(db, c.req.param("id")))))
    // Links the ADR of an open or answered question. Only the ADR changes: no status, answer, run or wakeup.
    .patch("/:id", async (c) => {
      const { adr } = await readBody(c, UpdateQuestion);
      const row = await db.write(async (tx) => {
        const question = await requireQuestion(tx, c.req.param("id"));
        const [row] = await tx.update(questions).set({ adr }).where(eq(questions.id, question.id)).returning(fields(questions));
        return { ...row!, watchId: question.watchId, chatId: question.chatId, team: question.team, waits: question.waits };
      });
      return c.json(toQuestion(row));
    })
    // Escalates an open question to the user: the owner becomes user, with the reason. 409 when the question is answered
    // or is already of the user, so the first reason stays. No status, answer, run or wakeup changes.
    .post("/:id/escalate", async (c) => {
      const { reason } = await readBody(c, EscalateQuestion);
      const row = await db.write(async (tx) => {
        const question = await requireQuestion(tx, c.req.param("id"));
        if (question.status === "answered") throw conflict("question is already answered");
        if (question.owner === "user") throw conflict("the question is already of the user");
        const [row] = await tx
          .update(questions)
          .set({ owner: "user", ownerReason: reason })
          .where(eq(questions.id, question.id))
          .returning(fields(questions));
        return { ...row!, watchId: question.watchId, chatId: question.chatId, team: question.team, waits: question.waits };
      });
      return c.json(toQuestion(row));
    })
    // The answer of the user, or of the overseer (writerOf). Only an answer to a question that waits wakes its run.
    .post("/:id/answer", async (c) => {
      const input = await readBody(c, AnswerQuestion);
      const writer = writerOf(c);
      const row = await db.write(async (tx) => {
        const question = await requireQuestion(tx, c.req.param("id"));
        if (question.status === "answered") throw conflict("question is already answered");
        // A question of the user takes the answer of the user: from the web, or from the overseer on behalf of the user.
        if (question.owner === "user" && writer.actor === "overseer") throw conflict("the question is of the user");
        if (input.optionKey !== null && !question.options.some((o) => o.key === input.optionKey)) {
          throw new HttpError(400, {
            error: "validation failed",
            issues: [{ path: "optionKey", message: "not an option of this question" }],
          });
        }
        const [updated] = await tx
          .update(questions)
          .set({
            status: "answered",
            answerOptionKey: input.optionKey,
            answerText: input.text,
            answeredBy: writer.actor,
            answeredVia: writer.via,
            answeredAt: now(),
          })
          .where(and(eq(questions.id, question.id), eq(questions.status, "open")))
          .returning(fields(questions));
        // The global write lock of db.write (ADR 0014) runs the writes one after the other on any pool
        // size, so the read check above stops a second answer. The WHERE is a second protection: when it finds
        // no open question, another answer made the wakeup.
        if (!updated) throw conflict("question is already answered");
        // An answer to a question that does not wait (questionWaits, read in this transaction) resumes no run: its
        // run stopped, its watch is done, or it is of a chat.
        if (question.waits) await addWakeup(tx, { reason: "question-answered", runId: question.runId, refId: question.id });
        return { ...updated!, watchId: question.watchId, chatId: question.chatId, team: question.team, waits: false };
      });
      return c.json(toQuestion(row));
    });
}
