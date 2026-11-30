import { randomUUID } from "node:crypto";
import { and, asc, count, desc, eq, exists, inArray, isNotNull, isNull, ne, notInArray, sql } from "drizzle-orm";
import { Hono } from "hono";
import {
  ActivityListQuery,
  type Actor,
  type Activity,
  type Chat,
  ChatListQuery,
  type ChatOfItem,
  type ChatListItem,
  type ChatWithRuns,
  CreateChat,
  CreateMessage,
  CreateSuggestion,
  type Extraction,
  MAX_PENDING_CHAT_TITLE_TEXT,
  type Message,
  type PendingChatTitle,
  PendingChatTitlesQuery,
  type Run,
  SetChatTitle,
  StartChatRun,
  type StartedChat,
  type Suggestion,
  type Team,
  type Via,
  type WakeupReason,
} from "@watchtower/contract";
import { type Api, first, type Reader, type Store } from "../db/index.ts";
import { chatFields, chats, extractions, fields, issues, messages, questions, runs, wakeups, watches } from "../db/schema.ts";
import { conflict, notFound, now, readBody, teamQuery, tokenTeamOf, validate } from "../http.ts";
import { requireRowTeam } from "../row-team.ts";
import { startedBy, type Writer, writerOf } from "../writer.ts";
import { ACTIVITY_RETENTION_DAYS, listWatchActivity } from "./activity.ts";
import { listExtractions } from "../store/extractions.ts";
import { addUserMessage, latestRunUnstarted, listMessages, messageWaits } from "./messages.ts";
import { ofChat } from "./owner.ts";
import { requireRunnerTeam } from "./runner.ts";
import { requireNoActiveRun, selectRuns, toRun, toRuns } from "../store/runs.ts";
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
  // A new run has no stack report, no bundle version and no settings version.
  return toRun({ run: row!, stack: null, version: null, settings: null, usage: null }, null);
}

// Starts the chat and its first run. The team of the input, else WT. A team other than WT gets 400 while it has no
// runner report: no runner claims its runs (ADR 0033). extractionId or askId: the item whose Chat starts the chat.
export async function startChat(
  store: Store,
  input: { prompt: string; team?: Team; startedBy: Actor; startedVia?: Via; extractionId?: string; askId?: string },
): Promise<StartedChat> {
  const team = input.team ?? "WT";
  await requireRunnerTeam(store, team, "team");
  const [chat] = await store
    .insert(chats)
    .values({
      id: randomUUID(),
      team,
      startedBy: input.startedBy,
      startedVia: input.startedVia ?? null,
      createdAt: now(),
      extractionId: input.extractionId ?? null,
      askId: input.askId ?? null,
    })
    .returning(chatFields);
  return { chat: chat!, run: await insertChatRun(store, chat!, input.prompt) };
}

// The item of Chat: an extraction or an ask. blocked: why Chat cannot start a new chat about it, or null. facts: the
// lines of the first message after the watch. The new chat gets the team.
export type ChatItem = {
  kind: "extraction" | "ask";
  id: string;
  title: string;
  body: string;
  watchId: string | null;
  chatId: string | null;
  team: Team;
  blocked: string | null;
  facts: string[];
};

// The chat that Chat started about the item, or undefined.
async function chatOfItem(store: Reader, item: Pick<ChatItem, "kind" | "id">): Promise<Chat | undefined> {
  const column = item.kind === "extraction" ? chats.extractionId : chats.askId;
  return first(store.select(chatFields).from(chats).where(eq(column, item.id)).limit(1));
}

// The team of the watch or the chat of a row.
export async function ownerTeam(store: Reader, row: { watchId: string | null; chatId: string | null }): Promise<Team> {
  if (row.watchId !== null) {
    const watch = await first(store.select({ team: watches.team }).from(watches).where(eq(watches.id, row.watchId)).limit(1));
    if (watch) return watch.team;
  }
  return (await requireChat(store, row.chatId ?? "")).team;
}

// The lines of the first message that name the watch of the item: its issue and the title of the issue, and its PR.
// An item of a chat names the chat.
async function ownerLines(store: Reader, item: Pick<ChatItem, "watchId" | "chatId">): Promise<string[]> {
  if (item.watchId === null) return [`Chat: ${item.chatId}`];
  const watch = await first(
    store
      .select({ issue: watches.issue, title: issues.title, prUrl: watches.prUrl })
      .from(watches)
      .leftJoin(issues, eq(issues.key, watches.issue))
      .where(eq(watches.id, item.watchId))
      .limit(1),
  );
  const issue = [watch?.issue ?? "no issue", watch?.title].filter(Boolean).join(" ");
  return [`Watch: ${issue}`, `PR: ${watch?.prUrl ?? "none"}`];
}

// The first message of a chat about the item: what the agent does, the title and the body of the item, its watch or
// its chat, and the facts of its kind. The first line names the item, so the chat list tells the chats apart.
async function itemPrompt(store: Reader, item: ChatItem): Promise<string> {
  return [
    `Help the user decide on the ${item.kind} "${item.title}". The user takes the action on its card.`,
    "",
    `Title: ${item.title}`,
    "Body:",
    item.body || "(empty)",
    "",
    ...(await ownerLines(store, item)),
    ...item.facts,
  ].join("\n");
}

// Chat of an extraction or an ask: a new chat about the item and its first run, or the chat that the item has, also a
// closed one. The item stays as it is. 409 with blocked when the item has no chat and cannot get one. A rival chat
// after the read breaks the unique index of its column in a savepoint, and Chat gives the rival chat. The writer of the
// request starts the chat.
export async function chatAbout(store: Store, item: ChatItem, writer: Writer): Promise<{ started: ChatOfItem; created: boolean }> {
  const before = await chatOfItem(store, item);
  if (before) return { started: { chat: before, run: null }, created: false };
  if (item.blocked) throw conflict(item.blocked);
  const prompt = await itemPrompt(store, item);
  const of = item.kind === "extraction" ? { extractionId: item.id } : { askId: item.id };
  try {
    const started = await store.transaction((sp) => startChat(sp, { prompt, team: item.team, ...startedBy("user", writer), ...of }));
    return { started, created: true };
  } catch (err) {
    if (!itemConflict(err)) throw err;
    const chat = await chatOfItem(store, item);
    if (!chat) throw err;
    return { started: { chat, run: null }, created: false };
  }
}

// True for an error of the unique index of the item of a chat.
function itemConflict(err: unknown): boolean {
  for (let e = err; e instanceof Error; e = e.cause) {
    const { code, constraint } = e as { code?: unknown; constraint?: unknown };
    if (code === "23505" && (constraint === "chats_extraction_unique" || constraint === "chats_ask_unique")) return true;
  }
  return false;
}

// The wakeups that Close keeps pending: the runner files the extraction, and a filed extraction is not lost.
const keptOnClose: WakeupReason[] = ["file-extraction"];

// A queued, running or interrupted run has a turn to end, and the turn would end in a closed chat. A waiting run
// waits for the user, who is in the chat. A message of an acked wakeup waits again: Open and a new message send it.
export async function closeChat(store: Store, id: string, by: { actor: Actor; via: Via }): Promise<Chat> {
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

// The user opens a closed chat again. A chat of a team with no runner stays closed (requireRunnerTeam), for example
// after the delete of its team (ADR 0033): no runner claims its runs.
async function openChat(store: Store, id: string): Promise<Chat> {
  const chat = await requireChat(store, id);
  if (!chat.closedAt) return chat;
  await requireRunnerTeam(store, chat.team, "team");
  const [row] = await store.update(chats).set({ closedAt: null }).where(eq(chats.id, chat.id)).returning(chatFields);
  return row!;
}

// The first line of the prompt of the first run, else "No prompt".
const titleOf = (prompt: string | undefined) => prompt?.split("\n").find((line) => line.trim())?.trim() || "No prompt";

type ChatTitleFacts = Pick<ChatListItem, "title" | "titleSource" | "titleRefreshing" | "extractions">;
type ChatListFacts = ChatTitleFacts & Pick<ChatListItem, "latestRun">;

// The list facts of each chat by its id: the title and its source, the refresh request, the counts of the
// extractions, and the status, the stop and the error of the newest run.
async function listFacts(store: Reader, ids: string[]): Promise<Map<string, ChatListFacts>> {
  if (ids.length === 0) return new Map();
  const titleRows = await store
    .select({ id: chats.id, summaryTitle: chats.summaryTitle, titleRequestedAt: chats.titleRequestedAt })
    .from(chats)
    .where(inArray(chats.id, ids));
  const runRows = await store
    .select({ chatId: runs.chatId, prompt: runs.prompt, status: runs.status, stoppedAt: runs.stoppedAt, error: runs.error })
    .from(runs)
    .where(inArray(runs.chatId, ids))
    .orderBy(asc(runs.createdAt), asc(runs.seq));
  const counts = await store
    .select({
      chatId: extractions.chatId,
      filed: sql<number>`count(*) filter (where ${inArray(extractions.status, ["filed", "fixed"])})`.mapWith(Number),
      total: count(),
    })
    .from(extractions)
    .where(and(inArray(extractions.chatId, ids), ne(extractions.status, "dropped")))
    .groupBy(extractions.chatId);
  return new Map(
    titleRows.map((row) => {
      const of = runRows.filter((r) => r.chatId === row.id);
      const latest = of.at(-1);
      const n = counts.find((c) => c.chatId === row.id);
      return [
        row.id,
        {
          title: row.summaryTitle ?? titleOf(of[0]?.prompt),
          titleSource: row.summaryTitle === null ? "prompt" : "summary",
          titleRefreshing: row.titleRequestedAt !== null,
          extractions: { filed: n?.filed ?? 0, total: n?.total ?? 0 },
          latestRun: latest ? { status: latest.status, stoppedAt: latest.stoppedAt, error: latest.error } : null,
        },
      ];
    }),
  );
}

// The list facts of each chat: the title facts and the status, the stop and the error of the newest run.
async function toListItems(store: Reader, rows: Chat[]): Promise<ChatListItem[]> {
  const facts = await listFacts(store, rows.map((r) => r.id));
  return rows.map((chat) => ({ ...chat, ...facts.get(chat.id)! }));
}

// The chat with its title facts, runs, suggestions, searches and waits.
async function chatWithRuns(store: Reader, chat: Chat): Promise<ChatWithRuns> {
  const owner = ofChat(chat.id);
  const { latestRun: _, ...titleFacts } = (await listFacts(store, [chat.id])).get(chat.id)!;
  const list = await selectRuns(store).where(eq(runs.chatId, chat.id)).orderBy(asc(runs.createdAt), asc(runs.seq));
  return {
    ...chat,
    ...titleFacts,
    runs: await toRuns(store, list),
    suggestions: await listSuggestions(store, owner),
    searches: await listSearches(store, owner),
    messageWaits: await messageWaits(store, owner),
    latestRunUnstarted: await latestRunUnstarted(store, owner),
  };
}

// The summary title columns of a chat. 404 when the chat is not there.
async function titleState(store: Reader, id: string) {
  const row = await first(
    store
      .select({ summaryTitle: chats.summaryTitle, titleRequestedAt: chats.titleRequestedAt })
      .from(chats)
      .where(eq(chats.id, id))
      .limit(1),
  );
  if (!row) throw notFound("chat");
  return row;
}

// The user asks for a new summary title. The runner lists the request in the pending titles. A closed chat also takes
// it: the title job starts no run.
async function refreshTitle(store: Store, id: string): Promise<Chat> {
  const chat = await requireChat(store, id);
  const state = await titleState(store, chat.id);
  if (state.titleRequestedAt !== null) throw conflict("a title request waits");
  if (state.summaryTitle === null) throw conflict("the first title is not there yet");
  await store.update(chats).set({ titleRequestedAt: now() }).where(eq(chats.id, chat.id));
  return chat;
}

// The same instant: the store and the runner can give one instant in two text forms.
const sameAt = (a: string, b: string) => new Date(a).getTime() === new Date(b).getTime();

// The runner gives the summary title. requestedAt is the request that the title answers: the request of the chat, or
// null for the first title of a chat with no summary title. Any other requestedAt is late, and the title is not stored.
async function setTitle(store: Store, id: string, input: SetChatTitle): Promise<Chat> {
  const chat = await requireChat(store, id);
  const state = await titleState(store, chat.id);
  const answers =
    input.requestedAt === null
      ? state.summaryTitle === null && state.titleRequestedAt === null
      : state.titleRequestedAt !== null && sameAt(input.requestedAt, state.titleRequestedAt);
  if (!answers) throw conflict("a newer request waits, or a title is there");
  const [row] = await store
    .update(chats)
    .set({ summaryTitle: input.title, summaryTitleModel: input.model, summaryTitleAt: now(), titleRequestedAt: null })
    .where(eq(chats.id, chat.id))
    .returning(chatFields);
  return row!;
}

// The messages of the main agent that a pending title reads. A note of the runner is not a message of the agent.
const PENDING_REPLIES = 3;

// The chats of the team that wait for a summary title: the chats with a request, oldest request first, then the chats
// with no summary title and a message of the main agent that is not a note, newest first. At most limit. A chat with no run is not
// listed: the usage of the title needs a run.
export async function pendingChatTitles(store: Reader, team: Team, limit: number): Promise<PendingChatTitle[]> {
  const hasRun = exists(store.select({ id: runs.id }).from(runs).where(eq(runs.chatId, chats.id)));
  const requested = await store
    .select({ id: chats.id, requestedAt: chats.titleRequestedAt })
    .from(chats)
    .where(and(eq(chats.team, team), isNotNull(chats.titleRequestedAt), hasRun))
    .orderBy(asc(chats.titleRequestedAt), asc(chats.seq))
    .limit(limit);
  const firsts =
    requested.length < limit
      ? await store
          .select({ id: chats.id, requestedAt: chats.titleRequestedAt })
          .from(chats)
          .where(
            and(
              eq(chats.team, team),
              isNull(chats.summaryTitle),
              isNull(chats.titleRequestedAt),
              hasRun,
              exists(
                store
                  .select({ id: messages.id })
                  .from(messages)
                  .where(and(eq(messages.chatId, chats.id), eq(messages.author, "agent"), isNull(messages.subagentId), eq(messages.note, false))),
              ),
            ),
          )
          .orderBy(desc(chats.createdAt), desc(chats.seq))
          .limit(limit - requested.length)
      : [];
  const out: PendingChatTitle[] = [];
  for (const chat of [...requested, ...firsts]) {
    const runRows = await store
      .select({ id: runs.id, prompt: runs.prompt })
      .from(runs)
      .where(eq(runs.chatId, chat.id))
      .orderBy(asc(runs.createdAt), asc(runs.seq));
    const replies = await store
      .select({ text: messages.text })
      .from(messages)
      .where(and(eq(messages.chatId, chat.id), eq(messages.author, "agent"), isNull(messages.subagentId), eq(messages.note, false)))
      .orderBy(asc(messages.createdAt), asc(messages.seq))
      .limit(PENDING_REPLIES);
    out.push({ chatId: chat.id, runId: runRows.at(-1)!.id, requestedAt: chat.requestedAt, ...titleText(runRows[0]!.prompt, replies.map((r) => r.text)) });
  }
  return out;
}

// The prompt and the replies, cut to MAX_PENDING_CHAT_TITLE_TEXT characters in all, in that order. A reply with no
// room left is not in the list. A cut does not split a surrogate pair: the high half goes, so the text stays well
// formed. A reply that the cut makes empty is not in the list.
function titleText(prompt: string, replies: string[]): { prompt: string; replies: string[] } {
  let left = MAX_PENDING_CHAT_TITLE_TEXT;
  const take = (text: string) => {
    let part = text.slice(0, left);
    if (part.length < text.length && /[\uD800-\uDBFF]$/.test(part)) part = part.slice(0, -1);
    left -= part.length;
    return part;
  };
  const first = take(prompt);
  const rest: string[] = [];
  for (const reply of replies) {
    if (left === 0) break;
    const part = take(reply);
    if (part) rest.push(part);
  }
  return { prompt: first, replies: rest };
}

// GET /runner/chat-titles/pending: the chats of the team that wait for a summary title, for the title job of the runner.
export function chatTitleRoutes(db: Api) {
  return new Hono().get("/pending", async (c) => {
    const { team, limit } = validate(PendingChatTitlesQuery, teamQuery(c));
    return c.json((await pendingChatTitles(db, team, limit)) satisfies PendingChatTitle[]);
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
      // A team token starts a chat of its team only.
      const team = tokenTeamOf(c, input.team);
      const started = await db.write((tx) => startChat(tx, { ...input, team, ...startedBy(input.startedBy, writerOf(c)) }));
      return c.json(started satisfies StartedChat, 201);
    })
    // The open chats, or the closed ones. team: only the chats of the team. Newest first.
    .get("/", async (c) => {
      const { closed, team } = validate(ChatListQuery, teamQuery(c));
      const rows = await db
        .select(chatFields)
        .from(chats)
        .where(and(closed ? isNotNull(chats.closedAt) : isNull(chats.closedAt), team ? eq(chats.team, team) : undefined))
        .orderBy(desc(chats.createdAt), desc(chats.seq));
      return c.json((await toListItems(db, rows)) satisfies ChatListItem[]);
    })
    .get("/:id", async (c) => {
      const chat = await requireChat(db, c.req.param("id"));
      return c.json((await chatWithRuns(db, chat)) satisfies ChatWithRuns);
    })
    // The user asks for a new summary title: 202, the runner writes it later. The write changes the chats topic.
    .post("/:id/title/refresh", async (c) => {
      const chat = await db.write((tx) => refreshTitle(tx, c.req.param("id")));
      return c.json((await chatWithRuns(db, chat)) satisfies ChatWithRuns, 202);
    })
    // The summary title of the runner. The write changes the chats topic.
    .post("/:id/title", async (c) => {
      const input = await readBody(c, SetChatTitle);
      const chat = await db.write((tx) => setTitle(tx, c.req.param("id"), input));
      return c.json(chat satisfies Chat);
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
      const { row, repeat } = await db.write(async (tx) =>
        addSuggestion(tx, ofChat((await requireChat(tx, c.req.param("id"))).id), input, (before) => requireRowTeam(c, tx, "suggestion", before.id)),
      );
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
