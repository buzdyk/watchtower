import type { Client } from "@watchtower/contract";
import { retryPost } from "./post.ts";

// The notes of the runner in the messages of a watch: a line of the runner, not of the agent.
export function createNotes({ client, log }: { client: Client; log: (message: string) => void }) {
  // Posts the note in the messages of the watch, once for each run: no message of the run is one of
  // `same`. The agent replies of the run have the same author, so only the exact text of a note
  // matches. A failed read or post logs, and the turn goes on. True when the messages had the note
  // before the call.
  async function noteOnce(runId: string, watchId: string, text: string, same: readonly string[] = [text]): Promise<boolean> {
    const had = await hasNote(runId, watchId, same);
    if (had === false) await postNote(runId, text);
    return had === true;
  }

  // True when an agent message of the run is one of `same`. Null when the read fails: the read logs.
  async function hasNote(runId: string, watchId: string, same: readonly string[]): Promise<boolean | null> {
    try {
      const messages = await client.watches.messages(watchId);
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
