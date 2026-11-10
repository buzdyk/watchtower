import { describe, expect, it } from "vitest";
import { ApiRequestError, HANDOFF_SHAPE_IS_SET, type HandoffShape, NOT_A_HANDOFF_RUN } from "@watchtower/contract";
import { setup } from "./helpers.ts";

const errorOf = (promise: Promise<unknown>) => promise.catch((e: unknown) => e);

const jevShape: HandoffShape = {
  proof: "output",
  proofReason: "jev",
  review: "light",
  reviewReason: "jev",
  model: "jev-latest@1.14.0",
  pOutput: 0.92,
  pLight: 0.85,
};

const safeShape: HandoffShape = {
  proof: "shots",
  proofReason: "no-jev",
  review: "full",
  reviewReason: "no-jev",
  model: null,
  pOutput: null,
  pLight: null,
};

describe("Run.handoffShape", () => {
  it("is null on a new handoff run, and the runner sets it once", async () => {
    const { client } = await setup();
    const { run } = await client.watches.create({ issue: "WT-1", kind: "handoff" });
    expect(run.handoffShape).toBeNull();
    const set = await client.runs.update(run.id, { handoffShape: jevShape });
    expect(set.handoffShape).toEqual(jevShape);
    expect((await client.runs.get(run.id)).handoffShape).toEqual(jevShape);
    expect((await client.watches.get(run.watchId)).runs.map((r) => r.handoffShape)).toEqual([jevShape]);
  });

  it("goes with a change of status in the same PATCH", async () => {
    const { client } = await setup();
    const { run } = await client.watches.create({ issue: "WT-1", kind: "handoff" });
    const set = await client.runs.update(run.id, { status: "running", handoffShape: safeShape });
    expect(set).toMatchObject({ status: "running", handoffShape: safeShape });
  });

  it("refuses a second write with 409, also of the same shape, and keeps the first", async () => {
    const { client } = await setup();
    const { run } = await client.watches.create({ issue: "WT-1", kind: "handoff" });
    await client.runs.update(run.id, { handoffShape: jevShape });
    for (const shape of [safeShape, jevShape]) {
      const err = await errorOf(client.runs.update(run.id, { handoffShape: shape }));
      expect(err).toBeInstanceOf(ApiRequestError);
      expect(err).toMatchObject({ status: 409, body: { error: HANDOFF_SHAPE_IS_SET } });
    }
    expect((await client.runs.get(run.id)).handoffShape).toEqual(jevShape);
  });

  it("refuses a shape on a run that is not a handoff run with 409, and writes nothing of the PATCH", async () => {
    const { client } = await setup();
    const { run } = await client.watches.create({ issue: "WT-1" });
    const err = await errorOf(client.runs.update(run.id, { status: "running", handoffShape: safeShape }));
    expect(err).toMatchObject({ status: 409, body: { error: NOT_A_HANDOFF_RUN } });
    expect(await client.runs.get(run.id)).toMatchObject({ status: "queued", handoffShape: null });
  });

  it("refuses a shape that is not a HandoffShape with 400", async () => {
    const { call, client } = await setup();
    const { run } = await client.watches.create({ issue: "WT-1", kind: "handoff" });
    for (const handoffShape of [
      null,
      { ...safeShape, proof: "video" },
      { ...safeShape, reviewReason: "maybe" },
      { ...jevShape, pOutput: 1.2 },
      { proof: "shots", review: "full" },
    ]) {
      expect((await call("PATCH", `/runs/${run.id}`, { handoffShape })).status).toBe(400);
    }
    expect((await client.runs.get(run.id)).handoffShape).toBeNull();
  });
});

describe("Watch.fullHandoff", () => {
  it("is false on a new watch", async () => {
    const { client } = await setup();
    const { watch } = await client.watches.create({ issue: "WT-1" });
    expect(watch.fullHandoff).toBe(false);
    expect((await client.watches.get(watch.id)).fullHandoff).toBe(false);
  });

  it("POST /watches/:id/full-handoff sets and clears it, and the watch reads give it", async () => {
    const { client } = await setup();
    const { watch } = await client.watches.create({ issue: "WT-1" });
    expect(await client.watches.setFullHandoff(watch.id, { fullHandoff: true })).toMatchObject({ id: watch.id, fullHandoff: true });
    expect((await client.watches.get(watch.id)).fullHandoff).toBe(true);
    expect((await client.watches.list({ issue: "WT-1" })).map((w) => w.fullHandoff)).toEqual([true]);
    // The same value again gives the watch as it is.
    expect((await client.watches.setFullHandoff(watch.id, { fullHandoff: true })).fullHandoff).toBe(true);
    expect((await client.watches.setFullHandoff(watch.id, { fullHandoff: false })).fullHandoff).toBe(false);
    expect((await client.watches.get(watch.id)).fullHandoff).toBe(false);
  });

  it("a done watch takes it too", async () => {
    const { client } = await setup();
    const { watch, run } = await client.watches.create({ issue: "WT-1" });
    await client.runs.update(run.id, { status: "done" });
    await client.watches.done(watch.id);
    expect((await client.watches.setFullHandoff(watch.id, { fullHandoff: true })).fullHandoff).toBe(true);
  });

  it("gives 400 for a body without a boolean, and 404 for a watch that does not exist", async () => {
    const { call, client } = await setup();
    const { watch } = await client.watches.create({ issue: "WT-1" });
    for (const body of [{}, { fullHandoff: "true" }, { fullHandoff: null }]) {
      expect((await call("POST", `/watches/${watch.id}/full-handoff`, body)).status).toBe(400);
    }
    expect((await call("POST", "/watches/nope/full-handoff", { fullHandoff: true })).status).toBe(404);
    expect((await client.watches.get(watch.id)).fullHandoff).toBe(false);
  });
});
