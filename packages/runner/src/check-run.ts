import type { Client, Wakeup } from "@watchtower/contract";

// The error of a check run. The runner starts no check run: the claim and the resume fail it.
export const NO_CHECK_RUN = "The runner does not start a check run.";

// The resume of a check run, also of a check run with a session: no turn. The update comes before the acks, as for a
// run with no session. The runner gives back a chat message, as it gets no turn.
export async function failCheckRun(client: Pick<Client, "runs" | "wakeups">, runId: string, wakeup: Wakeup, wakeups: Wakeup[]): Promise<"failed"> {
  await client.runs.update(runId, { status: "failed", error: NO_CHECK_RUN });
  if (wakeup.reason === "chat-reply") await client.wakeups.ack(wakeup.id, { delivered: false });
  else for (const w of wakeups) await client.wakeups.ack(w.id);
  return "failed";
}
