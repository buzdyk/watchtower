import { randomUUID } from "node:crypto";
import { asc, desc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { Ask, RecordAsk } from "@watchtower/contract";
import { type Api, first, type Reader, type Store } from "../db/index.ts";
import { asks, fields, type Row } from "../db/schema.ts";
import { conflict, notFound, now, readBody, validate } from "../http.ts";
import { requireRun } from "./runs.ts";
import { requireNotDone, requireWatch } from "./watches.ts";

type AskRow = Row<typeof asks>;

const ListQuery = Ask.pick({ status: true }).partial();

const toAsk = ({ toolCallId: _t, ...row }: AskRow): Ask => row;

async function requireAsk(store: Reader, id: string): Promise<Ask> {
  const row = await first(store.select(fields(asks)).from(asks).where(eq(asks.id, id)).limit(1));
  if (!row) throw notFound("ask");
  return toAsk(row);
}

// The asks of the watch, oldest first.
export async function listAsks(store: Reader, watchId: string): Promise<Ask[]> {
  const rows = await store.select(fields(asks)).from(asks).where(eq(asks.watchId, watchId)).orderBy(asc(asks.createdAt), asc(asks.seq));
  return rows.map(toAsk);
}

// Closes an open ask. 409 for an ask that is not open, also for a repeat call. The watch can be done: open
// asks do not block Mark done, and the user still closes them after it.
async function closeAsk(store: Store, id: string, status: "done" | "dismissed"): Promise<Ask> {
  const ask = await requireAsk(store, id);
  if (ask.status !== "open") throw conflict(`ask is already ${ask.status}`);
  const [row] = await store.update(asks).set({ status, closedAt: now() }).where(eq(asks.id, ask.id)).returning(fields(asks));
  return toAsk(row!);
}

export function askRoutes(db: Api) {
  return new Hono()
    // The asks of all the watches. Newest first.
    .get("/", async (c) => {
      const { status } = validate(ListQuery, c.req.query());
      const rows = await db
        .select(fields(asks))
        .from(asks)
        .where(status ? eq(asks.status, status) : undefined)
        .orderBy(desc(asks.createdAt), desc(asks.seq));
      return c.json(rows.map(toAsk) satisfies Ask[]);
    })
    // The ask goes on the watch of the run. The run does not wait for it.
    .post("/", async (c) => {
      const { runId, ...input } = await readBody(c, RecordAsk);
      const { row, repeat } = await db.write(async (tx) => {
        // The agent sends a tool call again when the response was lost. That call gets the stored
        // row, also when the watch is done now.
        if (input.toolCallId !== undefined) {
          const before = await first(tx.select(fields(asks)).from(asks).where(eq(asks.toolCallId, input.toolCallId)).limit(1));
          if (before) return { row: toAsk(before), repeat: true };
        }
        const run = await requireRun(tx, runId);
        // As for an extraction: a done watch gets no new item for the user.
        requireNotDone(await requireWatch(tx, run.watchId));
        const [inserted] = await tx
          .insert(asks)
          .values({ id: randomUUID(), watchId: run.watchId, runId: run.id, ...input, status: "open", createdAt: now(), closedAt: null })
          .returning(fields(asks));
        return { row: toAsk(inserted!), repeat: false };
      });
      return c.json(row satisfies Ask, repeat ? 200 : 201);
    })
    .post("/:id/done", async (c) => {
      const row = await db.write((tx) => closeAsk(tx, c.req.param("id"), "done"));
      return c.json(row satisfies Ask);
    })
    .post("/:id/dismiss", async (c) => {
      const row = await db.write((tx) => closeAsk(tx, c.req.param("id"), "dismissed"));
      return c.json(row satisfies Ask);
    });
}
