import { randomUUID } from "node:crypto";
import { asc, desc, eq, sql } from "drizzle-orm";
import type { Message } from "@watchtower/contract";
import type { Store } from "../db/index.ts";
import { messages, runs, sessions } from "../db/schema.ts";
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

// A user message resumes the session of the latest run of the watch, through a chat-reply wakeup.
// While the agent works, the runner keeps the wakeup until the turn ends. A session that does not run
// needs an Agent SDK session ID to resume, also after a failed run. A run with no session yet gets no
// wakeup.
export function addUserMessage(store: Store, watchId: string, text: string): Message {
  const message = insertMessage(store, { watchId, author: "user", runId: null, text });
  const latest = store
    .select({ sessionId: sessions.id, status: sessions.status, sdkSessionId: sessions.sdkSessionId })
    .from(runs)
    .leftJoin(sessions, eq(sessions.id, runs.sessionId))
    .where(eq(runs.watchId, watchId))
    .orderBy(desc(runs.createdAt), desc(sql`${runs}.rowid`))
    .limit(1)
    .get();
  if (latest?.sessionId && (latest.status === "running" || latest.sdkSessionId)) {
    addWakeup(store, { reason: "chat-reply", sessionId: latest.sessionId, refId: message.id });
  }
  return message;
}
