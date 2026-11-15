import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, isNull, notExists, or } from "drizzle-orm";
import type { Actor, Message, MessageSubagent, Via } from "@watchtower/contract";
import { first, type Reader, type Store } from "../db/index.ts";
import { fields, messages, type Row, runs, wakeups, watches } from "../db/schema.ts";
import { now } from "../http.ts";
import { byOwner, type Owner, ownerOf } from "./owner.ts";
import { addWakeup } from "./wakeups.ts";
import { closedInStore, isOps } from "./watches.ts";

// The messages of the watch or the chat, oldest first.
export async function listMessages(store: Reader, owner: Owner): Promise<Message[]> {
  const rows = await store
    .select(fields(messages))
    .from(messages)
    .where(byOwner(messages, owner))
    .orderBy(asc(messages.createdAt), asc(messages.seq));
  return rows.map(toMessage);
}

export async function insertMessage(
  store: Store,
  message: Owner & {
    author: Message["author"];
    runId: string | null;
    text: string;
    subagent?: MessageSubagent | null;
    actor?: Actor | null;
    via?: Via;
  },
): Promise<Message> {
  const { subagent, ...rest } = message;
  const [row] = await store
    .insert(messages)
    .values({
      id: randomUUID(),
      ...rest,
      subagentId: subagent?.id ?? null,
      subagentLabel: subagent?.label ?? null,
      createdAt: now(),
    })
    .returning(fields(messages));
  return toMessage(row!);
}

// A row without a subagent ID, for example from before the subagent columns, has no subagent.
// Message does not show the actor and the via.
function toMessage(row: Row<typeof messages>): Message {
  const { subagentId, subagentLabel, actor: _actor, via: _via, ...rest } = row;
  return { ...rest, subagent: subagentId ? { id: subagentId, label: subagentLabel || "Subagent" } : null };
}

// The latest run of the watch or the chat.
export function latestRun(store: Reader, owner: Owner) {
  return first(
    store
      .select({
        id: runs.id,
        status: runs.status,
        sdkSessionId: runs.sdkSessionId,
        worktree: runs.worktree,
        kind: runs.kind,
        stoppedAt: runs.stoppedAt,
      })
      .from(runs)
      .where(byOwner(runs, owner))
      .orderBy(desc(runs.createdAt), desc(runs.seq))
      .limit(1),
  );
}

// A user message resumes the latest run through a chat-reply wakeup when its agent has an Agent SDK
// session: before that, a run that fails could not resume. Otherwise the run gets it when its agent
// gets a session. A message that waits from earlier goes to the run too. by: who wrote it. The author stays user.
export async function addUserMessage(store: Store, owner: Owner, text: string, by: { actor: Actor; via: Via }): Promise<Message> {
  const message = await insertMessage(store, { ...owner, author: "user", runId: null, text, actor: by.actor, via: by.via });
  const latest = await latestRun(store, owner);
  if (latest?.sdkSessionId) await wakeForWaitingMessages(store, { id: latest.id, ...owner });
  return message;
}

// Each user message of the watch or the chat that waits gets a chat-reply wakeup for the run. Only the latest run
// gets the messages: the messages after a later run go to that run.
export async function wakeForWaitingMessages(store: Store, run: { id: string; watchId: string | null; chatId: string | null }) {
  const owner = ownerOf(run);
  if ((await latestRun(store, owner))?.id !== run.id) return;
  for (const message of await unwokenMessages(store, owner)) {
    await addWakeup(store, { reason: "chat-reply", runId: run.id, refId: message.id });
  }
}

// The runner gave a chat message back: its run did not resume. The latest run gets the message when it
// is another run with a session. The run that gave it back does not get it again, so that the runner
// does not give it back on each poll. Else the message waits for the next run, or the next message. A
// withdrawn message goes to no run.
export async function giveBackMessage(store: Store, wakeup: { runId: string }, messageId: string) {
  const message = await first(
    store.select({ watchId: messages.watchId, chatId: messages.chatId }).from(messages).where(eq(messages.id, messageId)).limit(1),
  );
  if (!message) return;
  const owner = ownerOf(message);
  const latest = await latestRun(store, owner);
  if (latest?.sdkSessionId && latest.id !== wakeup.runId) await wakeForWaitingMessages(store, { id: latest.id, ...owner });
}

// The user messages of the watch that are not withdrawn and have no chat-reply wakeup that waits or that
// gave the message to the agent, oldest first.
function unwokenMessages(store: Reader, owner: Owner) {
  return store
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        byOwner(messages, owner),
        eq(messages.author, "user"),
        isNull(messages.withdrawnAt),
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
    .orderBy(asc(messages.createdAt), asc(messages.seq));
}

// True when the run is done or failed and has no Agent SDK session ID, or the user stopped it: no agent of it reads
// a user message.
const unreading = (run: { status: string; sdkSessionId: string | null; stoppedAt: string | null }) =>
  run.stoppedAt !== null || ((run.status === "done" || run.status === "failed") && !run.sdkSessionId);

// True when the latest run of the watch is done or failed and has no Agent SDK session ID, or the user stopped
// it: no agent reads a user message now.
export async function latestRunUnstarted(store: Reader, owner: Owner): Promise<boolean> {
  const latest = await latestRun(store, owner);
  if (!latest) return false;
  return unreading(latest);
}

// True when the latest run of the owner of the message is a later run than the run of the wakeup, and an agent of it
// can still read the message: the run has an Agent SDK session, or it is queued or active, and the user did not stop
// it.
export async function laterReader(store: Reader, wakeup: { runId: string }, messageId: string): Promise<boolean> {
  const message = await first(
    store.select({ watchId: messages.watchId, chatId: messages.chatId }).from(messages).where(eq(messages.id, messageId)).limit(1),
  );
  if (!message) return false;
  const latest = await latestRun(store, ownerOf(message));
  return latest !== undefined && latest.id !== wakeup.runId && !unreading(latest);
}

// True while a user message waits for the agent: a chat-reply wakeup has no ack, or a message has no
// wakeup that waits or that the agent read. In an ops watch, only a chat-reply wakeup with no ack counts: the
// watch takes no new run to read the other messages (ADR 0017). In a watch whose PR merged, also only a
// chat-reply wakeup with no ack counts: a handoff run cannot resume with no open PR, so a message that the runner
// gave back goes to no run, and it must not keep the watch from Mark done. Resume makes it wait again. In a watch
// whose issue is closed in the store (closedInStore), also only a chat-reply wakeup with no ack counts: no run starts
// a turn on a closed issue (WT-674, WT-717), so a message that went back to a run with no session waits for no run
// (WT-898). The message stays: when a sync writes the issue open again, it waits again.
export async function messageWaits(store: Reader, owner: Owner): Promise<boolean> {
  const pendingOnly = owner.watchId !== null && ((await isOps(store, owner.watchId)) || (await settled(store, owner.watchId)));
  if (!pendingOnly && (await first(unwokenMessages(store, owner).limit(1)))) return true;
  const waiting = await first(
    store
      .select({ id: wakeups.id })
      .from(wakeups)
      .innerJoin(runs, eq(runs.id, wakeups.runId))
      .where(and(byOwner(runs, owner), eq(wakeups.reason, "chat-reply"), isNull(wakeups.ackedAt)))
      .limit(1),
  );
  return waiting !== undefined;
}

// True when the PR of the watch merged, or its issue is closed in the store.
async function settled(store: Reader, watchId: string): Promise<boolean> {
  const row = await first(
    store.select({ at: watches.prMergedAt, issue: watches.issue }).from(watches).where(eq(watches.id, watchId)).limit(1),
  );
  if (row?.at) return true;
  return row?.issue ? closedInStore(store, row.issue) : false;
}
