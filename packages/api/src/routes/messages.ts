import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, isNull, notExists, or, sql } from "drizzle-orm";
import type { Message, MessageSubagent } from "@watchtower/contract";
import type { Store } from "../db/index.ts";
import { messages, runs, wakeups } from "../db/schema.ts";
import { now } from "../http.ts";
import { addWakeup } from "./wakeups.ts";

// The chat of the watch, oldest first.
export function listMessages(store: Store, watchId: string): Message[] {
  return store
    .select()
    .from(messages)
    .where(eq(messages.watchId, watchId))
    .orderBy(asc(messages.createdAt), asc(sql`rowid`))
    .all()
    .map(toMessage);
}

export function insertMessage(
  store: Store,
  message: {
    watchId: string;
    author: Message["author"];
    runId: string | null;
    text: string;
    subagent?: MessageSubagent | null;
  },
): Message {
  const { subagent, ...rest } = message;
  const row = store
    .insert(messages)
    .values({
      id: randomUUID(),
      ...rest,
      subagentId: subagent?.id ?? null,
      subagentLabel: subagent?.label ?? null,
      createdAt: now(),
    })
    .returning()
    .get();
  return toMessage(row);
}

// A row without a subagent ID, for example from before the subagent columns, has no subagent.
function toMessage(row: typeof messages.$inferSelect): Message {
  const { subagentId, subagentLabel, ...rest } = row;
  return { ...rest, subagent: subagentId ? { id: subagentId, label: subagentLabel || "Subagent" } : null };
}

// The latest run of the watch.
export function latestRun(store: Store, watchId: string) {
  return store
    .select({ id: runs.id, status: runs.status, sdkSessionId: runs.sdkSessionId, worktree: runs.worktree })
    .from(runs)
    .where(eq(runs.watchId, watchId))
    .orderBy(desc(runs.createdAt), desc(sql`${runs}.rowid`))
    .limit(1)
    .get();
}

// A user message resumes the latest run through a chat-reply wakeup when its agent has an Agent SDK
// session: before that, a run that fails could not resume. Otherwise the run gets it when its agent
// gets a session. A message that waits from earlier goes to the run too.
export function addUserMessage(store: Store, watchId: string, text: string): Message {
  const message = insertMessage(store, { watchId, author: "user", runId: null, text });
  const latest = latestRun(store, watchId);
  if (latest?.sdkSessionId) wakeForWaitingMessages(store, { id: latest.id, watchId });
  return message;
}

// Each user message of the watch that waits gets a chat-reply wakeup for the run. Only the latest run
// gets the messages: the messages after a later run go to that run.
export function wakeForWaitingMessages(store: Store, run: { id: string; watchId: string }) {
  if (latestRun(store, run.watchId)?.id !== run.id) return;
  for (const message of unwokenMessages(store, run.watchId).all()) addWakeup(store, { reason: "chat-reply", runId: run.id, refId: message.id });
}

// The runner gave a chat message back: its run did not resume. The latest run gets the message when it
// is another run with a session. The run that gave it back does not get it again, so that the runner
// does not give it back on each poll. Else the message waits for the next run, or the next message.
export function giveBackMessage(store: Store, wakeup: { runId: string }, messageId: string) {
  const message = store.select({ watchId: messages.watchId }).from(messages).where(eq(messages.id, messageId)).get();
  if (!message) return;
  const latest = latestRun(store, message.watchId);
  if (latest?.sdkSessionId && latest.id !== wakeup.runId) wakeForWaitingMessages(store, { id: latest.id, watchId: message.watchId });
}

// The user messages of the watch with no chat-reply wakeup that waits or that gave the message to the
// agent, oldest first.
function unwokenMessages(store: Store, watchId: string) {
  return store
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.watchId, watchId),
        eq(messages.author, "user"),
        notExists(
          store
            .select({ id: wakeups.id })
            .from(wakeups)
            .where(
              and(
                eq(wakeups.reason, "chat-reply"),
                eq(wakeups.refId, messages.id),
                or(isNull(wakeups.ackedAt), eq(wakeups.delivered, true)),
              ),
            ),
        ),
      ),
    )
    .orderBy(asc(messages.createdAt), asc(sql`${messages}.rowid`));
}

// True when the latest run of the watch is done or failed and has no Agent SDK session ID: no agent
// reads a user message now.
export function latestRunUnstarted(store: Store, watchId: string): boolean {
  const latest = latestRun(store, watchId);
  return latest !== undefined && (latest.status === "done" || latest.status === "failed") && !latest.sdkSessionId;
}

// True while a user message waits for the agent: a chat-reply wakeup has no ack, or a message has no
// wakeup that waits or that the agent read.
export function messageWaits(store: Store, watchId: string): boolean {
  if (unwokenMessages(store, watchId).get()) return true;
  const waiting = store
    .select({ id: wakeups.id })
    .from(wakeups)
    .innerJoin(runs, eq(runs.id, wakeups.runId))
    .where(and(eq(runs.watchId, watchId), eq(wakeups.reason, "chat-reply"), isNull(wakeups.ackedAt)))
    .get();
  return waiting !== undefined;
}
