import { randomUUID } from "node:crypto";
import { asc, desc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { Ask, RecordAsk } from "@watchtower/contract";
import { type Api, first, type Reader, type Store } from "../db/index.ts";
import { asks, fields, issues, runs, watches } from "../db/schema.ts";
import { conflict, notFound, now, readBody, validate } from "../http.ts";
import { requireWatchRun } from "./owner.ts";
import { requireRun } from "./runs.ts";
import { requireNotDone, requireWatch } from "./watches.ts";

const ListQuery = Ask.pick({ status: true }).partial();

// Each read of an ask names the watch that asked: the issue of the watch, its title from the synced issues and the
// kind of the run. An ask of a chat, a record from before ADR 0038, has no issue.
function selectAsks(store: Reader) {
  const { toolCallId: _t, ...columns } = fields(asks);
  return store
    .select({ ...columns, watchIssue: watches.issue, watchIssueTitle: issues.title, runKind: runs.kind })
    .from(asks)
    .leftJoin(watches, eq(watches.id, asks.watchId))
    .innerJoin(runs, eq(runs.id, asks.runId))
    .leftJoin(issues, eq(issues.key, watches.issue));
}

async function requireAsk(store: Reader, id: string): Promise<Ask> {
  const row = await first(selectAsks(store).where(eq(asks.id, id)).limit(1));
  if (!row) throw notFound("ask");
  return row;
}

// The asks of the watch, oldest first.
export async function listAsks(store: Reader, watchId: string): Promise<Ask[]> {
  return selectAsks(store).where(eq(asks.watchId, watchId)).orderBy(asc(asks.createdAt), asc(asks.seq));
}

// Closes an open ask. 409 for an ask that is not open, also for a repeat call. The watch can be done: open
// asks do not block Mark done, and the user still closes them after it.
async function closeAsk(store: Store, id: string, status: "done" | "dismissed"): Promise<Ask> {
  const ask = await requireAsk(store, id);
  if (ask.status !== "open") throw conflict(`ask is already ${ask.status}`);
  await store.update(asks).set({ status, closedAt: now() }).where(eq(asks.id, ask.id));
  return requireAsk(store, ask.id);
}

export function askRoutes(db: Api) {
  return new Hono()
    // The asks of all the watches. Newest first.
    .get("/", async (c) => {
      const { status } = validate(ListQuery, c.req.query());
      const rows = await selectAsks(db)
        .where(status ? eq(asks.status, status) : undefined)
        .orderBy(desc(asks.createdAt), desc(asks.seq));
      return c.json(rows satisfies Ask[]);
    })
    // The ask goes on the watch of the run. The run does not wait for it.
    .post("/", async (c) => {
      const { runId, ...input } = await readBody(c, RecordAsk);
      const { row, repeat } = await db.write(async (tx) => {
        // The agent sends a tool call again when the response was lost. That call gets the stored
        // row, also when the watch is done now.
        if (input.toolCallId !== undefined) {
          const before = await first(tx.select({ id: asks.id }).from(asks).where(eq(asks.toolCallId, input.toolCallId)).limit(1));
          if (before) return { row: await requireAsk(tx, before.id), repeat: true };
        }
        // The person is in the chat, so a chat run asks in its reply (ADR 0038).
        const run = requireWatchRun(await requireRun(tx, runId), "ask");
        // As for an extraction: a done watch gets no new item for the user.
        requireNotDone(await requireWatch(tx, run.watchId));
        const id = randomUUID();
        await tx.insert(asks).values({ id, watchId: run.watchId, chatId: null, runId: run.id, ...input, status: "open", createdAt: now(), closedAt: null });
        return { row: await requireAsk(tx, id), repeat: false };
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
