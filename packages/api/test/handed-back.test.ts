import { describe, expect, it } from "vitest";
import { NOT_A_HANDOFF_RUN, RUN_IS_NOT_RUNNING, RUN_TURN_OF_OTHER_RUNNER } from "@watchtower/contract";
import { setup } from "./helpers.ts";

const errorOf = (promise: Promise<unknown>) => promise.catch((e: unknown) => e);
const RUNNER = "00000000-0000-4000-8000-0000000000a1";
const OTHER = "00000000-0000-4000-8000-0000000000b2";

describe("Run.handedBack", () => {
  it("is false on a new run, and the end of a handoff run sets it, and the run and watch reads give it", async () => {
    const { client } = await setup();
    const { run } = await client.watches.create({ issue: "WT-1", kind: "handoff" });
    expect(run.handedBack).toBe(false);
    await client.runs.claim();
    const done = await client.runs.update(run.id, { status: "done", handedBack: true });
    expect(done).toMatchObject({ status: "done", handedBack: true });
    expect((await client.runs.get(run.id)).handedBack).toBe(true);
    expect((await client.watches.get(run.watchId!)).runs.map((r) => r.handedBack)).toEqual([true]);
  });

  it("refuses handedBack on a run that is not a handoff run with 409, and keeps it false", async () => {
    const { client } = await setup();
    const { run } = await client.watches.create({ issue: "WT-1", kind: "scoping" });
    await client.runs.claim();
    const err = await errorOf(client.runs.update(run.id, { status: "done", handedBack: true }));
    expect(err).toMatchObject({ status: 409, body: { error: NOT_A_HANDOFF_RUN } });
    expect(await client.runs.get(run.id)).toMatchObject({ status: "running", handedBack: false });
  });

  it("takes handedBack alone on the running run from the runner of its turn, and refuses it from another runner or on a run that is not running", async () => {
    const { client } = await setup();
    const { run } = await client.watches.create({ issue: "WT-1", kind: "handoff" });
    await client.runs.claim({ runner: RUNNER });
    const other = await errorOf(client.runs.update(run.id, { handedBack: true, runner: OTHER }));
    expect(other).toMatchObject({ status: 409, body: { error: RUN_TURN_OF_OTHER_RUNNER } });
    expect(await client.runs.get(run.id)).toMatchObject({ status: "running", handedBack: false });
    expect(await client.runs.update(run.id, { handedBack: true, runner: RUNNER })).toMatchObject({ status: "running", handedBack: true });
    await client.runs.update(run.id, { status: "done", runner: RUNNER });
    const ended = await errorOf(client.runs.update(run.id, { handedBack: true, runner: RUNNER }));
    expect(ended).toMatchObject({ status: 409, body: { error: RUN_IS_NOT_RUNNING } });
    expect(await client.runs.get(run.id)).toMatchObject({ status: "done", handedBack: true });
  });

  it("stores handedBack false on a handoff run that handed back, at the end of a later turn", async () => {
    const { client } = await setup();
    const { run } = await client.watches.create({ issue: "WT-1", kind: "handoff" });
    await client.runs.claim({ runner: RUNNER });
    await client.runs.update(run.id, { status: "done", handedBack: true, runner: RUNNER });
    await client.runs.update(run.id, { status: "running", runner: RUNNER });
    const done = await client.runs.update(run.id, { status: "done", handedBack: false, runner: RUNNER });
    expect(done).toMatchObject({ status: "done", handedBack: false });
    expect((await client.runs.get(run.id)).handedBack).toBe(false);
  });
});
