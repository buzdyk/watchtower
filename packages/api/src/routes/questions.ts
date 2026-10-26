import { randomUUID } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import { AnswerQuestion, CreateQuestion, Question, RecordDecision, UpdateQuestion } from "@watchtower/contract";
import type { Db, Store } from "../db/index.ts";
import { questions, runs } from "../db/schema.ts";
import { conflict, HttpError, notFound, now, readBody, validate } from "../http.ts";
import { requireRun } from "./runs.ts";
import { addWakeup } from "./wakeups.ts";
import { reopenForRun } from "./watches.ts";

const ListQuery = Question.pick({ status: true, issue: true, runId: true }).partial();

type Row = typeof questions.$inferSelect;

function toQuestion({ answerOptionKey, answerText, answeredBy, answeredAt, toolCallId: _t, ...row }: Row): Question {
  const answer =
    answeredBy !== null && answeredAt !== null
      ? { optionKey: answerOptionKey, text: answerText, answeredBy, answeredAt }
      : null;
  return { ...row, answer };
}

function requireQuestion(store: Store, id: string): Row {
  const row = store.select().from(questions).where(eq(questions.id, id)).get();
  if (!row) throw notFound("question");
  return row;
}

// The row of an earlier call with the same tool call ID. The agent sends a tool call again when
// the response was lost, and that call must not make a second row.
function sentBefore(store: Store, toolCallId: string | undefined): Row | undefined {
  if (toolCallId === undefined) return undefined;
  return store.select().from(questions).where(eq(questions.toolCallId, toolCallId)).get();
}

export function questionRoutes(db: Db) {
  return new Hono()
    .post("/", async (c) => {
      const input = await readBody(c, CreateQuestion);
      const { row, repeat } = db.transaction((tx) => {
        const before = sentBefore(tx, input.toolCallId);
        if (before) return { row: before, repeat: true };
        const at = now();
        if (input.runId !== null) {
          const run = requireRun(tx, input.runId);
          // Only a running run waits: the agent asks during a turn. An ended run stays as it is, so that it
          // does not become active next to another active run of its issue.
          tx.update(runs)
            .set({ status: "waiting", updatedAt: at })
            .where(and(eq(runs.id, run.id), eq(runs.status, "running")))
            .run();
          reopenForRun(tx, run);
        }
        const inserted = tx
          .insert(questions)
          .values({ id: randomUUID(), ...input, status: "open", createdAt: at })
          .returning()
          .get();
        return { row: inserted, repeat: false };
      });
      return c.json(toQuestion(row), repeat ? 200 : 201);
    })
    // The run goes on, so its status stays and no wakeup is made.
    .post("/decisions", async (c) => {
      const { pick, reason, ...input } = await readBody(c, RecordDecision);
      const { row, repeat } = db.transaction((tx) => {
        const before = sentBefore(tx, input.toolCallId);
        if (before) return { row: before, repeat: true };
        requireRun(tx, input.runId);
        const at = now();
        const inserted = tx
          .insert(questions)
          .values({
            id: randomUUID(),
            ...input,
            recommendation: pick,
            status: "answered",
            answerOptionKey: pick,
            answerText: reason,
            answeredBy: "agent",
            answeredAt: at,
            createdAt: at,
          })
          .returning()
          .get();
        return { row: inserted, repeat: false };
      });
      return c.json(toQuestion(row), repeat ? 200 : 201);
    })
    .get("/", (c) => {
      const { status, issue, runId } = validate(ListQuery, c.req.query());
      const rows = db
        .select()
        .from(questions)
        .where(
          and(
            status ? eq(questions.status, status) : undefined,
            issue ? eq(questions.issue, issue) : undefined,
            runId ? eq(questions.runId, runId) : undefined,
          ),
        )
        .orderBy(desc(questions.createdAt), desc(sql`rowid`))
        .all();
      return c.json(rows.map(toQuestion));
    })
    .get("/:id", (c) => c.json(toQuestion(requireQuestion(db, c.req.param("id")))))
    // Links the ADR of an open or answered question. Only the ADR changes: no status, answer, run or wakeup.
    .patch("/:id", async (c) => {
      const { adr } = await readBody(c, UpdateQuestion);
      const row = db.transaction((tx) => {
        const question = requireQuestion(tx, c.req.param("id"));
        return tx.update(questions).set({ adr }).where(eq(questions.id, question.id)).returning().get();
      });
      return c.json(toQuestion(row));
    })
    .post("/:id/answer", async (c) => {
      const input = await readBody(c, AnswerQuestion);
      const row = db.transaction((tx) => {
        const question = requireQuestion(tx, c.req.param("id"));
        if (question.status === "answered") throw conflict("question is already answered");
        if (input.optionKey !== null && !question.options.some((o) => o.key === input.optionKey)) {
          throw new HttpError(400, {
            error: "validation failed",
            issues: [{ path: "optionKey", message: "not an option of this question" }],
          });
        }
        const updated = tx
          .update(questions)
          .set({
            status: "answered",
            answerOptionKey: input.optionKey,
            answerText: input.text,
            answeredBy: "user",
            answeredAt: now(),
          })
          .where(eq(questions.id, question.id))
          .returning()
          .get();
        // A question without a run has no run to resume. The next scoping run reads the answer.
        if (question.runId !== null) {
          addWakeup(tx, { reason: "question-answered", runId: question.runId, refId: question.id });
        }
        return updated;
      });
      return c.json(toQuestion(row));
    });
}
