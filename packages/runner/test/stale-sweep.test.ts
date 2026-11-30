import { ApiRequestError, type Run, UnreadableRunError } from "@watchtower/contract";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { interruptStale } from "../src/stale-sweep.ts";
import { run } from "./fakes.ts";

const T0 = Date.parse("2026-10-28T10:00:00.000Z");
const HEARTBEAT_MS = 1_000;
const REASON = "No heartbeat.";
const iso = (ms: number) => new Date(ms).toISOString();

function unreadable(runId: string, kind: string): UnreadableRunError {
  const parsed = z.object({ id: z.string() }).safeParse({ id: 1 });
  return new UnreadableRunError(runId, { id: runId, kind }, parsed.error!);
}

// The side of the sweep checks the ops runs, as the supervisor.
const ops = (id: string, over: Partial<Run> = {}) => run({ id, kind: "ops", claimedAt: iso(T0), lastHeartbeatAt: null, ...over });
const fresh = iso(T0 - 3 * HEARTBEAT_MS);
const stale = iso(T0 - 3 * HEARTBEAT_MS - 1);

describe("interruptStale", () => {
  it.each<{
    name: string;
    runs: Run[];
    unreadable?: UnreadableRunError[];
    interrupt?: () => Promise<unknown>;
    // The answers of stopped(), in order. The last one repeats.
    stops?: boolean[];
    interrupted: string[];
    running: string[];
    skipped?: string[];
    logs?: string[];
  }>([
    { name: "keeps a run with a fresh heartbeat", runs: [ops("r1", { lastHeartbeatAt: fresh })], interrupted: [], running: ["r1"] },
    {
      name: "interrupts a run with a stale heartbeat",
      runs: [ops("r1", { lastHeartbeatAt: stale, claimedAt: iso(T0) })],
      interrupted: ["r1"],
      running: [],
      logs: [`ops run r1: ${REASON}`],
    },
    { name: "takes the claim of a run with no heartbeat", runs: [ops("r1", { claimedAt: stale })], interrupted: ["r1"], running: [] },
    { name: "keeps a run with no heartbeat and no claim", runs: [ops("r1", { claimedAt: null })], interrupted: [], running: ["r1"] },
    { name: "keeps a run that skip takes", runs: [ops("skip", { claimedAt: stale })], interrupted: [], running: ["skip"] },
    { name: "keeps a stale run of the other side", runs: [run({ id: "r1", kind: "scoping", claimedAt: stale })], interrupted: [], running: ["r1"] },
    {
      name: "swallows a 409 and drops the run",
      runs: [ops("r1", { claimedAt: stale }), ops("r2", { claimedAt: stale })],
      interrupt: () => Promise.reject(new ApiRequestError(409, { error: "not running" })),
      interrupted: ["r1", "r2"],
      running: [],
      logs: [],
    },
    { name: "interrupts nothing after a stop before the interrupt", runs: [ops("r1", { claimedAt: stale })], stops: [false, true], interrupted: [], running: [] },
    {
      name: "reads nothing after a stop in the list",
      runs: [ops("r1", { lastHeartbeatAt: fresh })],
      unreadable: [unreadable("u1", "ops")],
      stops: [true],
      interrupted: [],
      running: [],
      skipped: [],
    },
    {
      name: "gives only the unreadable runs of its side to skipUnreadable",
      runs: [],
      unreadable: [unreadable("u1", "ops"), unreadable("u2", "scoping")],
      interrupted: [],
      running: [],
      skipped: ["u1"],
    },
  ])("$name", async (c) => {
    const interrupt = vi.fn(c.interrupt ?? (() => Promise.resolve()));
    const stops = [...(c.stops ?? [false])];
    const skipUnreadable = vi.fn();
    const log = vi.fn();
    const running = await interruptStale({
      client: { runs: { listReadable: async () => ({ runs: c.runs, unreadable: c.unreadable ?? [] }), interrupt } as never },
      now: () => T0,
      heartbeatMs: HEARTBEAT_MS,
      owns: (kind) => kind === "ops",
      skip: (r) => r.id === "skip",
      reason: REASON,
      skipUnreadable,
      stopped: () => (stops.length > 1 ? stops.shift()! : stops[0]!),
      log,
    });
    expect(interrupt.mock.calls).toEqual(c.interrupted.map((id) => [id, REASON]));
    expect(running.map((r) => r.id)).toEqual(c.running);
    expect(skipUnreadable.mock.calls.map(([err]) => err.runId)).toEqual(c.skipped ?? []);
    if (c.logs) expect(log.mock.calls.map(([line]) => line)).toEqual(c.logs);
  });

  it("throws an interrupt error that is not a 409", async () => {
    const interrupt = () => Promise.reject(new ApiRequestError(500, { error: "boom" }));
    await expect(
      interruptStale({
        client: { runs: { listReadable: async () => ({ runs: [ops("r1", { claimedAt: stale })], unreadable: [] }), interrupt } as never },
        now: () => T0,
        heartbeatMs: HEARTBEAT_MS,
        owns: (kind) => kind === "ops",
        skip: () => false,
        reason: REASON,
        skipUnreadable: () => {},
        stopped: () => false,
        log: () => {},
      }),
    ).rejects.toThrow("boom");
  });
});
