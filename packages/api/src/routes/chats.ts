import { randomUUID } from "node:crypto";
import { and, asc, count, desc, eq, inArray, isNotNull, isNull, notInArray } from "drizzle-orm";
import { Hono } from "hono";
import {
  ActivityListQuery,
  type Actor,
  type Activity,
  type Chat,
  ChatListQuery,
  type ChatListItem,
  type ChatWithRuns,
  CreateChat,
  CreateMessage,
  CreateSuggestion,
  type Extraction,
  type Message,
  type Run,
  StartChatRun,
  type StartedChat,
  type Suggestion,
  type Team,
  type Via,
  type WakeupReason,
} from "@watchtower/contract";
import { type Api, first, type Reader, type Store } from "../db/index.ts";
import { chatFields, chats, extractions, fields, questions, runs, wakeups } from "../db/schema.ts";
import { conflict, notFound, now, readBody, validate } from "../http.ts";
import { startedBy, writerOf } from "../writer.ts";
import { ACTIVITY_RETENTION_DAYS, listWatchActivity } from "./activity.ts";
import { listExtractions } from "./extractions.ts";
import { addUserMessage, latestRunUnstarted, listMessages, messageWaits } from "./messages.ts";
import { ofChat } from "./owner.ts";
import { requireRunnerTeam } from "./runner.ts";
import { requireNoActiveRun, selectRuns, toRun, toRuns } from "./runs.ts";
import { listSearches } from "./searches.ts";
import { addSuggestion, listSuggestions } from "./suggestions.ts";

export async function requireChat(store: Reader, id: string): Promise<Chat> {
  const row = await first(store.select(chatFields).from(chats).where(eq(chats.id, id)).limit(1));
  if (!row) throw notFound("chat");
  return row;
}

// Throws 409 when the chat is closed. A closed chat gets no message and no turn.
export function requireChatOpen(chat: Chat) {
  if (chat.closedAt) throw conflict("the chat is closed");
}

// Queues a chat run in the chat: a chat run has no issue, and the prompt is the first message to the agent.
async function insertChatRun(store: Store, chat: Chat, prompt: string): Promise<Run> {
  const run = { watchId: null, chatId: chat.id, issue: null };
  await requireNoActiveRun(store, run);
  const at = now();
  const [row] = await store
    .insert(runs)
    .values({ id: randomUUID(), ...run, kind: "chat", prompt, status: "queued", createdAt: at, updatedAt: at, statusAt: at })
    .returning(fields(runs));
  // A new run has no stack report and no bundle version.
  return toRun({ run: row!, stack: null, version: null, usage: null }, null);
}

// Starts the chat and its first run. The team of the input, else WT. A team other than WT gets 400 while it has no
// runner report: no runner claims its runs (ADR 0033).
export async function startChat(store: Store, input: { prompt: string; team?: Team; startedBy: Actor; startedVia?: Via }): Promise<StartedChat> {
  const team = input.team ?? "WT";
  await requireRunnerTeam(store, team, "team");
  const [chat] = await store
    .insert(chats)
    .values({ id: randomUUID(), team, startedBy: input.startedBy, startedVia: input.startedVia ?? null, createdAt: now() })
    .returning(chatFields);
  return { chat: chat!, run: await insertChatRun(store, chat!, input.prompt) };
}

// The wakeups that Close keeps pending: the runner files the extraction, and a filed extraction is not lost.
const keptOnClose: WakeupReason[] = ["file-extraction"];

// A queued, running or interrupted run has a turn to end, and the turn would end in a closed chat. A waiting run
// waits for the user, who is in the chat. A message of an acked wakeup waits again: Open and a new message send it.
async function closeChat(store: Store, id: string, by: { actor: Actor; via: Via }): Promise<Chat> {
  const chat = await requireChat(store, id);
  if (chat.closedAt) return chat;
  const busy = await first(
    store
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.chatId, chat.id), inArray(runs.status, ["queued", "running", "interrupted"])))
      .limit(1),
  );
  if (busy) throw conflict("the chat run is queued, running or interrupted");
  const at = now();
  await store
    .update(runs)
    .set({ status: "done", turnWakeupId: null, forcedAt: null, updatedAt: at, statusAt: at })
    .where(and(eq(runs.chatId, chat.id), eq(runs.status, "waiting")));
  const ofChatRuns = store.select({ id: runs.id }).from(runs).where(eq(runs.chatId, chat.id));
  await store
    .update(questions)
    .set({ status: "answered", answerText: "The chat is closed. No run reads this answer.", answeredBy: "watchtower", answeredAt: at })
    .where(and(inArray(questions.runId, ofChatRuns), eq(questions.status, "open")));
  await store
    .update(wakeups)
    .set({ ackedAt: at, delivered: false })
    .where(and(inArray(wakeups.runId, ofChatRuns), isNull(wakeups.ackedAt), notInArray(wakeups.reason, keptOnClose)));
  const [row] = await store
    .update(chats)
    .set({ closedAt: at, closedBy: by.actor, closedVia: by.via })
    .where(eq(chats.id, chat.id))
    .returning(chatFields);
  return row!;
}

async function openChat(store: Store, id: string): Promise<Chat> {
  const chat = await requireChat(store, id);
  if (!chat.closedAt) return chat;
  const [row] = await store.update(chats).set({ closedAt: null }).where(eq(chats.id, chat.id)).returning(chatFields);
  return row!;
}

// The first line of the prompt of the first run, else "No prompt".
const titleOf = (prompt: string | undefined) => prompt?.split("\n").find((line) => line.trim())?.trim() || "No prompt";

// The list facts of each chat: the title, the status of the newest run and the count of unfiled extractions.
async function toListItems(store: Reader, rows: Chat[]): Promise<ChatListItem[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const runRows = await store
    .select({ chatId: runs.chatId, prompt: runs.prompt, status: runs.status })
    .from(runs)
    .where(inArray(runs.chatId, ids))
    .orderBy(asc(runs.createdAt), asc(runs.seq));
  const unfiled = await store
    .select({ chatId: extractions.chatId, n: count() })
    .from(extractions)
    .where(and(inArray(extractions.chatId, ids), eq(extractions.status, "unfiled")))
    .groupBy(extractions.chatId);
  return rows.map((chat) => {
    const of = runRows.filter((r) => r.chatId === chat.id);
    const latest = of.at(-1);
    return {
      ...chat,
      title: titleOf(of[0]?.prompt),
      latestRun: latest ? { status: latest.status } : null,
      unfiled: unfiled.find((u) => u.chatId === chat.id)?.n ?? 0,
    };
  });
}

export type ChatRouteOptions = {
  // The API lists an activity row for this many days.
  activityRetentionDays?: number;
};

export function chatRoutes(db: Api, { activityRetentionDays = ACTIVITY_RETENTION_DAYS }: ChatRouteOptions = {}) {
  return new Hono()
    // Starts the chat and its first run in one transaction.
    .post("/", async (c) => {
      const input = await readBody(c, CreateChat);
      const started = await db.write((tx) => startChat(tx, { ...input, ...startedBy(input.startedBy, writerOf(c)) }));
      return c.json(started satisfies StartedChat, 201);
    })
    // The open chats, or the closed ones. Newest first.
    .get("/", async (c) => {
      const { closed } = validate(ChatListQuery, c.req.query());
      const rows = await db
        .select(chatFields)
        .from(chats)
        .where(closed ? isNotNull(chats.closedAt) : isNull(chats.closedAt))
        .orderBy(desc(chats.createdAt), desc(chats.seq));
      return c.json((await toListItems(db, rows)) satisfies ChatListItem[]);
    })
    .get("/:id", async (c) => {
      const chat = await requireChat(db, c.req.param("id"));
      const owner = ofChat(chat.id);
      const list = await selectRuns(db).where(eq(runs.chatId, chat.id)).orderBy(asc(runs.createdAt), asc(runs.seq));
      return c.json({
        ...chat,
        runs: await toRuns(db, list),
        suggestions: await listSuggestions(db, owner),
        searches: await listSearches(db, owner),
        messageWaits: await messageWaits(db, owner),
        latestRunUnstarted: await latestRunUnstarted(db, owner),
      } satisfies ChatWithRuns);
    })
    // A new run for a message that no agent reads: the run gets the message when its agent gets a session. A
    // closed chat gets no run.
    .post("/:id/runs", async (c) => {
      const input = await readBody(c, StartChatRun);
      const run = await db.write(async (tx) => {
        const chat = await requireChat(tx, c.req.param("id"));
        requireChatOpen(chat);
        return insertChatRun(tx, chat, input.prompt);
      });
      return c.json(run satisfies Run, 201);
    })
    .get("/:id/messages", async (c) => {
      const chat = await requireChat(db, c.req.param("id"));
      return c.json((await listMessages(db, ofChat(chat.id))) satisfies Message[]);
    })
    // A closed chat gets no message: no run resumes in it.
    .post("/:id/messages", async (c) => {
      const input = await readBody(c, CreateMessage);
      const row = await db.write(async (tx) => {
        const chat = await requireChat(tx, c.req.param("id"));
        requireChatOpen(chat);
        return addUserMessage(tx, ofChat(chat.id), input.text, writerOf(c));
      });
      return c.json(row satisfies Message, 201);
    })
    .get("/:id/extractions", async (c) => {
      const chat = await requireChat(db, c.req.param("id"));
      return c.json((await listExtractions(db, ofChat(chat.id))) satisfies Extraction[]);
    })
    // The activity of all the runs of the chat, newest first.
    .get("/:id/activity", async (c) => {
      const { limit } = validate(ActivityListQuery, c.req.query());
      const chat = await requireChat(db, c.req.param("id"));
      return c.json((await listWatchActivity(db, ofChat(chat.id), limit, activityRetentionDays)) satisfies Activity[]);
    })
    // An issue list of the agent of a run of the chat. A closed chat also takes it: it starts no run.
    .post("/:id/suggestions", async (c) => {
      const input = await readBody(c, CreateSuggestion);
      const { row, repeat } = await db.write(async (tx) => addSuggestion(tx, ofChat((await requireChat(tx, c.req.param("id"))).id), input));
      return c.json(row satisfies Suggestion, repeat ? 200 : 201);
    })
    .post("/:id/close", async (c) => {
      const chat = await db.write((tx) => closeChat(tx, c.req.param("id"), writerOf(c)));
      return c.json(chat satisfies Chat);
    })
    .post("/:id/open", async (c) => {
      const chat = await db.write((tx) => openChat(tx, c.req.param("id")));
      return c.json(chat satisfies Chat);
    });
}
