import type { Client, Message } from "@watchtower/contract";
import { retryPost } from "./post.ts";

// The watch or the chat of a run: exactly one of the two is set (ADR 0038).
export type RunOwner = { watchId: string | null; chatId: string | null };

// The messages of the watch or the chat of the run, oldest first.
export function ownerMessages(client: Client, owner: RunOwner): Promise<Message[]> {
  return owner.chatId !== null ? client.chats.messages(owner.chatId) : client.watches.messages(owner.watchId!);
}

// The runs of the watch or the chat of the run, and true when the watch is done or the chat is closed.
export async function ownerState(client: Client, owner: RunOwner): Promise<{ runs: { id: string }[]; ended: boolean }> {
  if (owner.chatId !== null) {
    const chat = await client.chats.get(owner.chatId);
    return { runs: chat.runs, ended: chat.closedAt !== null };
  }
  const watch = await client.watches.get(owner.watchId!);
  return { runs: watch.runs, ended: watch.doneAt !== null };
}

// The notes of the runner in the messages of a watch or a chat: a line of the runner, not of the agent.
export function createNotes({ client, log }: { client: Client; log: (message: string) => void }) {
  // Posts the note in the messages of the watch, once for each run: no message of the run is one of
  // `same`. The agent replies of the run have the same author, so only the exact text of a note
  // matches. A failed read or post logs, and the turn goes on. True when the messages had the note
  // before the call.
  async function noteOnce(runId: string, owner: RunOwner, text: string, same: readonly string[] = [text]): Promise<boolean> {
    const had = await hasNote(runId, owner, same);
    if (had === false) await postNote(runId, text);
    return had === true;
  }

  // True when an agent message of the run is one of `same`. Null when the read fails: the read logs.
  async function hasNote(runId: string, owner: RunOwner, same: readonly string[]): Promise<boolean | null> {
    try {
      const messages = await ownerMessages(client, owner);
      return messages.some((m) => m.runId === runId && m.author === "agent" && same.includes(m.text));
    } catch (err) {
      log(`note ${runId}: ${err}`);
      return null;
    }
  }

  // Posts the note at the first init of the turn. An SDK stream can send more than one init message.
  function noteAtInit(runId: string, text: string): () => Promise<void> {
    let posted = false;
    return async () => {
      if (posted) return;
      posted = true;
      await postNote(runId, text);
    };
  }

  // Posts the note in the messages of the watch. A failed post logs, and the turn goes on.
  // True when the post succeeds.
  async function postNote(runId: string, text: string): Promise<boolean> {
    return retryPost((o) => client.runs.addMessage(runId, { text }, o)).then(
      () => true,
      (err) => (log(`note ${runId}: ${err}`), false),
    );
  }

  return { noteOnce, hasNote, noteAtInit, postNote };
}

export type Notes = ReturnType<typeof createNotes>;
