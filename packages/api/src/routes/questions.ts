import { randomUUID } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import { AnswerQuestion, CreateQuestion, Question, RecordDecision } from "@watchtower/contract";
import type { Db, Store } from "../db/index.ts";
import { questions, sessions } from "../db/schema.ts";
import { conflict, HttpError, notFound, now, readBody, validate } from "../http.ts";
import { requireSession } from "./sessions.ts";
import { addWakeup } from "./wakeups.ts";
import { reopenForSession } from "./watches.ts";

const ListQuery = Question.pick({ status: true, issue: true, sessionId: true }).partial();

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
        if (input.sessionId !== null) {
          requireSession(tx, input.sessionId);
          tx.update(sessions)
            .set({ status: "waiting", updatedAt: at })
            .where(eq(sessions.id, input.sessionId))
            .run();
          reopenForSession(tx, input.sessionId);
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
    // The session goes on, so its status stays and no wakeup is made.
    .post("/decisions", async (c) => {
      const { pick, reason, ...input } = await readBody(c, RecordDecision);
      const { row, repeat } = db.transaction((tx) => {
        const before = sentBefore(tx, input.toolCallId);
        if (before) return { row: before, repeat: true };
        requireSession(tx, input.sessionId);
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
      const { status, issue, sessionId } = validate(ListQuery, c.req.query());
      const rows = db
        .select()
        .from(questions)
        .where(
          and(
            status ? eq(questions.status, status) : undefined,
            issue ? eq(questions.issue, issue) : undefined,
            sessionId ? eq(questions.sessionId, sessionId) : undefined,
          ),
        )
        .orderBy(desc(questions.createdAt), desc(sql`rowid`))
        .all();
      return c.json(rows.map(toQuestion));
    })
    .get("/:id", (c) => c.json(toQuestion(requireQuestion(db, c.req.param("id")))))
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
        // A question without a session has no session to resume. The next scoping session reads the answer.
        if (question.sessionId !== null) {
          addWakeup(tx, { reason: "question-answered", sessionId: question.sessionId, refId: question.id });
        }
        return updated;
      });
      return c.json(toQuestion(row));
    });
}
