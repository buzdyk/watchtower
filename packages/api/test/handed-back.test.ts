import { describe, expect, it } from "vitest";
import { NOT_A_HANDOFF_RUN } from "@watchtower/contract";
import { setup } from "./helpers.ts";

const errorOf = (promise: Promise<unknown>) => promise.catch((e: unknown) => e);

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
});
