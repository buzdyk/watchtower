import { randomUUID } from "node:crypto";
import { and, asc, desc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { Ask, AskListQuery, type ChatOfItem, RecordAsk } from "@watchtower/contract";
import { type Api, first, type Reader, type Store } from "../db/index.ts";
import { asks, chats, fields, issues, runs, watches } from "../db/schema.ts";
import { conflict, notFound, now, readBody, teamQuery, validate } from "../http.ts";
import { requireRowTeam, requireRunTeam } from "../row-team.ts";
import { writerOf } from "../writer.ts";
import { chatAbout, ownerTeam } from "./chats.ts";
import { ownedByTeam, requireWatchRun } from "./owner.ts";
import { requireRun } from "../store/runs.ts";
import { requireNotDone, requireWatch } from "../store/watches.ts";

// Each read of an ask names the watch that asked: the issue of the watch, its title from the synced issues and the
// kind of the run. An ask of a chat, a record from before ADR 0038, has no issue. And the chat that Chat started about
// the ask: an ask has one at most.
function selectAsks(store: Reader) {
  const { toolCallId: _t, ...columns } = fields(asks);
  return store
    .select({ ...columns, watchIssue: watches.issue, watchIssueTitle: issues.title, runKind: runs.kind, startedChatId: chats.id })
    .from(asks)
    .leftJoin(watches, eq(watches.id, asks.watchId))
    .innerJoin(runs, eq(runs.id, asks.runId))
    .leftJoin(issues, eq(issues.key, watches.issue))
    .leftJoin(chats, eq(chats.askId, asks.id));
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
    // The asks of all the teams, or of the team of the query (AskListQuery). A team token gives its team. Newest first.
    .get("/", async (c) => {
      const { status, team } = validate(AskListQuery, teamQuery(c));
      const rows = await selectAsks(db)
        .where(and(status ? eq(asks.status, status) : undefined, team ? ownedByTeam(runs, team) : undefined))
        .orderBy(desc(asks.createdAt), desc(asks.seq));
      return c.json(rows satisfies Ask[]);
    })
    // One ask, with the chat that Chat started about it. 404 for an unknown ID.
    .get("/:id", async (c) => c.json((await requireAsk(db, c.req.param("id"))) satisfies Ask))
    // The ask goes on the watch of the run. The run does not wait for it.
    .post("/", async (c) => {
      const { runId, ...input } = await readBody(c, RecordAsk);
      const { row, repeat } = await db.write(async (tx) => {
        await requireRunTeam(c, tx, runId);
        // The agent sends a tool call again when the response was lost. That call gets the stored
        // row, also when the watch is done now.
        if (input.toolCallId !== undefined) {
          const before = await first(tx.select({ id: asks.id }).from(asks).where(eq(asks.toolCallId, input.toolCallId)).limit(1));
          if (before) {
            await requireRowTeam(c, tx, "ask", before.id);
            return { row: await requireAsk(tx, before.id), repeat: true };
          }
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
    // A chat about the ask, in the team of its watch or its chat: 201 with the new chat and its first run, or 200 with
    // the chat that it has. Only an open ask gets a new chat. The ask stays as it is.
    .post("/:id/chat", async (c) => {
      const writer = writerOf(c);
      const { started, created } = await db.write(async (tx) => {
        const ask = await requireAsk(tx, c.req.param("id"));
        return chatAbout(tx, {
          kind: "ask",
          id: ask.id,
          title: ask.title,
          body: ask.body,
          watchId: ask.watchId,
          chatId: ask.chatId,
          team: await ownerTeam(tx, ask),
          blocked: ask.status === "open" ? null : `ask is already ${ask.status}`,
          facts: [`URL: ${ask.url ?? "none"}`, `Label: ${ask.urlLabel ?? "none"}`],
        }, writer);
      });
      return c.json(started satisfies ChatOfItem, created ? 201 : 200);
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
