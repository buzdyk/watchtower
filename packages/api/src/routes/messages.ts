import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, gte, isNull, notExists, sql } from "drizzle-orm";
import type { Message } from "@watchtower/contract";
import type { Store } from "../db/index.ts";
import { messages, runs, sessions, wakeups } from "../db/schema.ts";
import { now } from "../http.ts";
import { addWakeup } from "./wakeups.ts";

// The chat of the watch, oldest first.
export function listMessages(store: Store, watchId: string): Message[] {
  return store
    .select()
    .from(messages)
    .where(eq(messages.watchId, watchId))
    .orderBy(asc(messages.createdAt), asc(sql`rowid`))
    .all();
}

export function insertMessage(
  store: Store,
  message: { watchId: string; author: Message["author"]; runId: string | null; text: string },
): Message {
  return store
    .insert(messages)
    .values({ id: randomUUID(), ...message, createdAt: now() })
    .returning()
    .get();
}

// The latest run of the watch and its session.
function latestRun(store: Store, watchId: string) {
  return store
    .select({ id: runs.id, runStatus: runs.status, sessionId: sessions.id, status: sessions.status, sdkSessionId: sessions.sdkSessionId })
    .from(runs)
    .leftJoin(sessions, eq(sessions.id, runs.sessionId))
    .where(eq(runs.watchId, watchId))
    .orderBy(desc(runs.createdAt), desc(sql`${runs}.rowid`))
    .limit(1)
    .get();
}

// A user message resumes the session of the latest run through a chat-reply wakeup: a running
// session, or one with an Agent SDK session ID. A latest run with no session gets a wakeup when its
// session attaches.
export function addUserMessage(store: Store, watchId: string, text: string): Message {
  const message = insertMessage(store, { watchId, author: "user", runId: null, text });
  const latest = latestRun(store, watchId);
  if (latest?.sessionId && (latest.status === "running" || latest.sdkSessionId)) {
    addWakeup(store, { reason: "chat-reply", sessionId: latest.sessionId, refId: message.id });
  }
  return message;
}

// A session attaches to a run. Each user message of the watch from the time of the run that has no
// wakeup gets a chat-reply wakeup for the session: the user sent it while the run was queued or
// started. The runner gives it to the agent after the first turn. Only the latest run gets the
// messages: the messages after a later run go to that run.
export function wakeForEarlyMessages(store: Store, run: { id: string; watchId: string; createdAt: string }, sessionId: string) {
  if (latestRun(store, run.watchId)?.id !== run.id) return;
  const early = store
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.watchId, run.watchId),
        eq(messages.author, "user"),
        gte(messages.createdAt, run.createdAt),
        notExists(
          store
            .select({ id: wakeups.id })
            .from(wakeups)
            .where(and(eq(wakeups.reason, "chat-reply"), eq(wakeups.refId, messages.id))),
        ),
      ),
    )
    .orderBy(asc(messages.createdAt), asc(sql`${messages}.rowid`))
    .all();
  for (const message of early) addWakeup(store, { reason: "chat-reply", sessionId, refId: message.id });
}

// True when the latest run of the watch is done or failed and has no Agent SDK session: no agent
// reads a user message now.
export function latestRunUnstarted(store: Store, watchId: string): boolean {
  const latest = latestRun(store, watchId);
  return latest !== undefined && (latest.runStatus === "done" || latest.runStatus === "failed") && !latest.sdkSessionId;
}

// True while a user message waits for the agent: a chat-reply wakeup of a session of the watch has no ack.
export function messageWaits(store: Store, watchId: string): boolean {
  const waiting = store
    .select({ id: wakeups.id })
    .from(wakeups)
    .innerJoin(runs, eq(runs.sessionId, wakeups.sessionId))
    .where(and(eq(runs.watchId, watchId), eq(wakeups.reason, "chat-reply"), isNull(wakeups.ackedAt)))
    .get();
  return waiting !== undefined;
}
