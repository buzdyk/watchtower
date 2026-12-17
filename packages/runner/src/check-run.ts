import type { Client, Run, Wakeup } from "@watchtower/contract";

// The error of a check run. The runner starts no check run: the claim and the resume fail it.
export const NO_CHECK_RUN = "The runner does not start a check run.";

// The resume of a check run, also of a check run with a session: no turn. An active check run fails, and the update
// comes before the acks, as for a run with no session. A chat message to an ended (done or failed) check run changes
// neither its status nor its error, as for a run with no session. The runner gives back each chat message, as it gets
// no turn.
export async function failCheckRun(
  client: Pick<Client, "runs" | "wakeups">,
  run: Pick<Run, "id" | "status">,
  wakeup: Wakeup,
  wakeups: Wakeup[],
): Promise<"failed"> {
  const ended = run.status === "done" || run.status === "failed";
  if (!(wakeup.reason === "chat-reply" && ended)) await client.runs.update(run.id, { status: "failed", error: NO_CHECK_RUN });
  if (wakeup.reason === "chat-reply") await client.wakeups.ack(wakeup.id, { delivered: false });
  else for (const w of wakeups) await client.wakeups.ack(w.id);
  return "failed";
}
