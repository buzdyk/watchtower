import type { Client } from "@watchtower/contract";
import { sleep } from "./abort.ts";
import { rawKind } from "./errors.ts";

// The time between two reads of the running runs in waitOpsIdle.
export const WAIT_OPS_IDLE_MS = 5_000;

// Resolves when no ops run is running: a run of kind ops, or a run that the contract cannot read with the raw kind
// ops. It reads GET /runs?status=running each pollMs. An api that does not answer, or that answers with an error,
// gets a new read after pollMs. No time limit.
export async function waitOpsIdle({
  client,
  pollMs = WAIT_OPS_IDLE_MS,
  signal = new AbortController().signal,
  log = console.error,
}: { client: Client; pollMs?: number; signal?: AbortSignal; log?: (line: string) => void }): Promise<void> {
  let last: string | null = null;
  const say = (line: string) => {
    if (line !== last) log(line);
    last = line;
  };
  for (;;) {
    signal.throwIfAborted();
    try {
      const { runs, unreadable } = await client.runs.listReadable({ status: "running" });
      const ops = [
        ...runs.filter((r) => r.kind === "ops" && r.status === "running").map((r) => r.id),
        ...unreadable.filter((err) => rawKind(err) === "ops").map((err) => err.runId ?? "without an ID"),
      ];
      if (ops.length === 0) return;
      say(`wait-ops-idle: the ops run ${ops.join(", ")} is running. A new read each ${pollMs / 1000} s.`);
    } catch (err) {
      say(`wait-ops-idle: no list of the running runs (${err}). A new read each ${pollMs / 1000} s.`);
    }
    await sleep(pollMs, signal);
  }
}
