import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  ApiRequestError,
  HANDOFF_SHAPE_IS_SET,
  type HandoffShape,
  NOT_A_HANDOFF_RUN,
  RUN_IS_NOT_RUNNING,
  RUN_IS_STOPPED,
  RUN_TURN_OF_OTHER_RUNNER,
} from "@watchtower/contract";
import { runs } from "../src/db/schema.ts";
import { setup } from "./helpers.ts";

const RUNNER_A = "00000000-0000-4000-8000-00000000000a";
const RUNNER_B = "00000000-0000-4000-8000-00000000000b";

const errorOf = (promise: Promise<unknown>) => promise.catch((e: unknown) => e);

// A new handoff run that the runner claimed: it is running.
async function runningHandoff(client: Awaited<ReturnType<typeof setup>>["client"]) {
  const { run } = await client.watches.create({ issue: "WT-1", kind: "handoff" }, { team: "WT" });
  expect(await client.runs.claim({ team: "WT" })).toMatchObject({ id: run.id, status: "running" });
  return run;
}

const jevShape: HandoffShape = {
  proof: "output",
  proofReason: "jev",
  review: "light",
  reviewReason: "jev",
  model: "jev-latest@1.14.0",
  pOutput: 0.92,
  pLight: 0.85,
  outputThreshold: 0.75,
  lightThreshold: 0.85,
  skimMaxLines: 120,
  reviewPaths: [],
  maxRounds: 3,
  codeLines: 40,
  testLines: 120,
};

const safeShape: HandoffShape = {
  proof: "shots",
  proofReason: "no-jev",
  review: "full",
  reviewReason: "no-jev",
  model: null,
  pOutput: null,
  pLight: null,
  outputThreshold: null,
  lightThreshold: null,
  skimMaxLines: null,
  reviewPaths: null,
  maxRounds: 0,
  codeLines: null,
  testLines: null,
};

describe("Run.handoffShape", () => {
  // A shape from before the thresholds has no key for them. No migration: the column is jsonb.
  it("reads a stored shape from before the thresholds with 0.8 for a Jev answer, and null with none", async () => {
    const { outputThreshold: _o, lightThreshold: _l, skimMaxLines: _m, ...oldJev } = { ...jevShape, pOutput: 0.92, pLight: 0.81 };
    const { outputThreshold: _so, lightThreshold: _sl, skimMaxLines: _sm, ...oldSafe } = safeShape;
    for (const [old, read] of [
      [oldJev, { ...oldJev, outputThreshold: 0.8, lightThreshold: 0.8, skimMaxLines: 50 }],
      [oldSafe, safeShape],
    ] as const) {
      const { client, db } = await setup();
      const run = await runningHandoff(client);
      await db.update(runs).set({ handoffShape: old as HandoffShape }).where(eq(runs.id, run.id));
      expect((await client.runs.get(run.id)).handoffShape).toEqual(read);
      expect((await client.watches.get(run.watchId!)).runs.map((r) => r.handoffShape)).toEqual([read]);
    }
  });

  // The api fills the keys, so a reader that does not parse with the contract gets them.
  it("gives the threshold keys of a stored shape from before the thresholds in the raw JSON of the run reads", async () => {
    const { outputThreshold: _o, lightThreshold: _l, skimMaxLines: _m, ...oldJev } = jevShape;
    const { outputThreshold: _so, lightThreshold: _sl, skimMaxLines: _sm, ...oldSafe } = safeShape;
    for (const [old, threshold, skimMaxLines] of [
      [oldJev, 0.8, 50],
      [oldSafe, null, null],
    ] as const) {
      const { call, client, db } = await setup();
      const run = await runningHandoff(client);
      await db.update(runs).set({ handoffShape: old as HandoffShape }).where(eq(runs.id, run.id));
      const read = { ...old, outputThreshold: threshold, lightThreshold: threshold, skimMaxLines };
      expect((await call("GET", `/runs/${run.id}`)).body.handoffShape).toStrictEqual(read);
      expect((await call("GET", "/runs")).body.map((r: { handoffShape: unknown }) => r.handoffShape)).toStrictEqual([read]);
      expect((await call("GET", `/watches/${run.watchId}`)).body.runs.map((r: { handoffShape: unknown }) => r.handoffShape)).toStrictEqual([read]);
    }
  });

  it("reads a stored shape with no skimMaxLines key with 50 for a Jev answer, skim or not, and null with none", async () => {
    const { skimMaxLines: _m, ...oldJev } = jevShape;
    const { skimMaxLines: _sm, ...oldSafe } = safeShape;
    const oldSkim = { ...oldJev, review: "skim", reviewReason: "size" };
    for (const [old, skimMaxLines] of [
      [oldJev, 50],
      [oldSkim, 50],
      [oldSafe, null],
    ] as const) {
      const { call, client, db } = await setup();
      const run = await runningHandoff(client);
      await db.update(runs).set({ handoffShape: old as HandoffShape }).where(eq(runs.id, run.id));
      expect((await client.runs.get(run.id)).handoffShape).toEqual({ ...old, skimMaxLines });
      expect((await call("GET", `/runs/${run.id}`)).body.handoffShape).toStrictEqual({ ...old, skimMaxLines });
    }
  });

  // A shape from before WT-845 has no reviewPaths key, and can have the reason hold-path.
  it("reads a stored shape with no reviewPaths key with null, and a stored shape with hold-path as it is", async () => {
    const { reviewPaths: _p, ...oldJev } = { ...jevShape, review: "full", reviewReason: "hold-path" };
    const { reviewPaths: _sp, ...oldSafe } = safeShape;
    for (const old of [oldJev, oldSafe]) {
      const { call, client, db } = await setup();
      const run = await runningHandoff(client);
      await db.update(runs).set({ handoffShape: old as HandoffShape }).where(eq(runs.id, run.id));
      expect((await client.runs.get(run.id)).handoffShape).toEqual({ ...old, reviewPaths: null });
      expect((await call("GET", `/runs/${run.id}`)).body.handoffShape).toStrictEqual({ ...old, reviewPaths: null });
    }
  });

  // A shape from before WT-921 has no maxRounds key. A shape with a cap keeps it, also a cap of 0.
  it("reads a stored shape with no maxRounds key with null, and a stored cap as it is", async () => {
    const { maxRounds: _r, ...oldJev } = jevShape;
    const { maxRounds: _sr, ...oldSafe } = safeShape;
    for (const [stored, read] of [
      [oldJev, { ...oldJev, maxRounds: null }],
      [oldSafe, { ...oldSafe, maxRounds: null }],
      [safeShape, safeShape],
    ] as const) {
      const { call, client, db } = await setup();
      const run = await runningHandoff(client);
      await db.update(runs).set({ handoffShape: stored as HandoffShape }).where(eq(runs.id, run.id));
      expect((await client.runs.get(run.id)).handoffShape).toEqual(read);
      expect((await call("GET", `/runs/${run.id}`)).body.handoffShape).toStrictEqual(read);
    }
  });

  it("a PATCH with a shape with no round cap gets 400", async () => {
    const { call, client } = await setup();
    const run = await runningHandoff(client);
    const { maxRounds: _r, ...noCap } = jevShape;
    for (const handoffShape of [noCap, { ...jevShape, maxRounds: null }, { ...jevShape, maxRounds: -1 }]) {
      expect((await call("PATCH", `/runs/${run.id}`, { handoffShape })).status).toBe(400);
    }
    expect((await client.runs.get(run.id)).handoffShape).toBeNull();
  });

  it("a PATCH sets a shape with the reason review-path and its review paths", async () => {
    const { client } = await setup();
    const run = await runningHandoff(client);
    const shape: HandoffShape = { ...jevShape, review: "full", reviewReason: "review-path", reviewPaths: ["packages/runner/src/gate.ts", "packages/runner/src/tools.ts"] };
    expect((await client.runs.update(run.id, { handoffShape: shape })).handoffShape).toEqual(shape);
    expect((await client.runs.get(run.id)).handoffShape).toEqual(shape);
  });

  it("is null on a new handoff run, and a PATCH sets it, and the run and watch reads give it", async () => {
    const { client } = await setup();
    const run = await runningHandoff(client);
    expect(run.handoffShape).toBeNull();
    const set = await client.runs.update(run.id, { handoffShape: jevShape });
    expect(set.handoffShape).toEqual(jevShape);
    expect((await client.runs.get(run.id)).handoffShape).toEqual(jevShape);
    expect((await client.watches.get(run.watchId!)).runs.map((r) => r.handoffShape)).toEqual([jevShape]);
  });

  it("goes with other keys in the same PATCH", async () => {
    const { client } = await setup();
    const run = await runningHandoff(client);
    const set = await client.runs.update(run.id, { cwd: "/w", handoffShape: safeShape });
    expect(set).toMatchObject({ status: "running", cwd: "/w", handoffShape: safeShape });
  });

  it("refuses a shape on a stopped run with 409 RUN_IS_STOPPED, and keeps it null", async () => {
    const { client } = await setup();
    const run = await runningHandoff(client);
    await client.runs.stop(run.id);
    const err = await errorOf(client.runs.update(run.id, { handoffShape: safeShape }));
    expect(err).toMatchObject({ status: 409, body: { error: RUN_IS_STOPPED } });
    expect((await client.runs.get(run.id)).handoffShape).toBeNull();
  });

  it("refuses a shape on a queued or a done run with 409 RUN_IS_NOT_RUNNING, and keeps it null", async () => {
    const { client } = await setup();
    const { run } = await client.watches.create({ issue: "WT-1", kind: "handoff" }, { team: "WT" });
    for (const body of [{ handoffShape: safeShape }, { status: "running" as const, handoffShape: safeShape }]) {
      expect(await errorOf(client.runs.update(run.id, body))).toMatchObject({ status: 409, body: { error: RUN_IS_NOT_RUNNING } });
    }
    expect(await client.runs.get(run.id)).toMatchObject({ status: "queued", handoffShape: null });
    await client.runs.claim({ team: "WT" });
    await client.runs.update(run.id, { status: "done" });
    const err = await errorOf(client.runs.update(run.id, { handoffShape: safeShape }));
    expect(err).toMatchObject({ status: 409, body: { error: RUN_IS_NOT_RUNNING } });
    expect((await client.runs.get(run.id)).handoffShape).toBeNull();
  });

  it("refuses a shape on a waiting run with 409 RUN_IS_NOT_RUNNING, also with a change to waiting, and keeps it null", async () => {
    const { client } = await setup();
    const run = await runningHandoff(client);
    await client.runs.update(run.id, { status: "waiting" });
    for (const body of [{ handoffShape: safeShape }, { status: "waiting" as const, handoffShape: safeShape }]) {
      expect(await errorOf(client.runs.update(run.id, body))).toMatchObject({ status: 409, body: { error: RUN_IS_NOT_RUNNING } });
    }
    expect(await client.runs.get(run.id)).toMatchObject({ status: "waiting", handoffShape: null });
  });

  // The heartbeat check of runner B interrupted the turn of runner A, and B resumed the run. The late shape of
  // the turn of A does not take the place of the shape of B.
  it("refuses a shape from the runner of an earlier turn with 409 RUN_TURN_OF_OTHER_RUNNER", async () => {
    const { client } = await setup();
    const { run } = await client.watches.create({ issue: "WT-1", kind: "handoff" }, { team: "WT" });
    expect(await client.runs.claim({ runner: RUNNER_A, team: "WT" })).toMatchObject({ id: run.id, status: "running" });
    await client.runs.interrupt(run.id, "No heartbeat.");
    await client.runs.update(run.id, { status: "running", runner: RUNNER_B });
    const err = await errorOf(client.runs.update(run.id, { handoffShape: jevShape, runner: RUNNER_A }));
    expect(err).toMatchObject({ status: 409, body: { error: RUN_TURN_OF_OTHER_RUNNER } });
    expect(await client.runs.get(run.id)).toMatchObject({ status: "running", handoffShape: null });
    expect((await client.runs.update(run.id, { handoffShape: safeShape, runner: RUNNER_B })).handoffShape).toEqual(safeShape);
  });

  // The response of the first write was lost, and the runner sends the same shape again.
  it("gives 200 for a second write of the same shape, also with the keys in another order, and changes nothing", async () => {
    const { client } = await setup();
    const run = await runningHandoff(client);
    await client.runs.update(run.id, { handoffShape: jevShape });
    const reordered = Object.fromEntries(Object.entries(jevShape).reverse()) as HandoffShape;
    for (const shape of [jevShape, reordered]) {
      const again = await client.runs.update(run.id, { cwd: "/w", handoffShape: shape });
      expect(again).toMatchObject({ status: "running", cwd: "/w", handoffShape: jevShape });
    }
    expect((await client.runs.get(run.id)).handoffShape).toEqual(jevShape);
  });

  // The claim picks again when the stored range ends before HEAD (ADR 0031): the agent did not run on the stored shape.
  it("replaces the stored shape with another shape on a run with no sdkSessionId", async () => {
    const { client } = await setup();
    const run = await runningHandoff(client);
    await client.runs.update(run.id, { handoffShape: jevShape });
    for (const shape of [safeShape, { ...jevShape, pLight: 0.9 }]) {
      expect((await client.runs.update(run.id, { handoffShape: shape })).handoffShape).toEqual(shape);
      expect((await client.runs.get(run.id)).handoffShape).toEqual(shape);
    }
  });

  // The claim compares the head of the pick of a skim of the size rule with HEAD (ADR 0031).
  it("stores the head of the pick of a skim of the size rule, and the run read gives it", async () => {
    const { client } = await setup();
    const run = await runningHandoff(client);
    const skim: HandoffShape = { ...jevShape, review: "skim", reviewReason: "size", head: "a".repeat(40) };
    expect((await client.runs.update(run.id, { handoffShape: skim })).handoffShape).toEqual(skim);
    expect((await client.runs.get(run.id)).handoffShape).toEqual(skim);
  });

  it("gives 200 for the same shape again on a run with an sdkSessionId, and changes nothing", async () => {
    const { client } = await setup();
    const run = await runningHandoff(client);
    await client.runs.update(run.id, { handoffShape: jevShape, sdkSessionId: "s-1" });
    expect((await client.runs.update(run.id, { handoffShape: jevShape })).handoffShape).toEqual(jevShape);
    expect(await client.runs.get(run.id)).toMatchObject({ sdkSessionId: "s-1", handoffShape: jevShape });
  });

  it("refuses another shape on a run with an sdkSessionId with 409 HANDOFF_SHAPE_IS_SET, and keeps the first", async () => {
    const { client } = await setup();
    const run = await runningHandoff(client);
    await client.runs.update(run.id, { handoffShape: jevShape, sdkSessionId: "s-1" });
    for (const shape of [safeShape, { ...jevShape, pLight: 0.9 }]) {
      const err = await errorOf(client.runs.update(run.id, { handoffShape: shape }));
      expect(err).toBeInstanceOf(ApiRequestError);
      expect(err).toMatchObject({ status: 409, body: { error: HANDOFF_SHAPE_IS_SET } });
    }
    expect((await client.runs.get(run.id)).handoffShape).toEqual(jevShape);
  });

  it("refuses a shape on a run that is not a handoff run with 409, and writes nothing of the PATCH", async () => {
    const { client } = await setup();
    const { run } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    const err = await errorOf(client.runs.update(run.id, { status: "running", handoffShape: safeShape }));
    expect(err).toMatchObject({ status: 409, body: { error: NOT_A_HANDOFF_RUN } });
    expect(await client.runs.get(run.id)).toMatchObject({ status: "queued", handoffShape: null });
  });

  it("refuses a shape that is not a HandoffShape with 400", async () => {
    const { call, client } = await setup();
    const run = await runningHandoff(client);
    for (const handoffShape of [
      null,
      { ...safeShape, proof: "video" },
      { ...safeShape, reviewReason: "maybe" },
      { ...jevShape, pOutput: 1.2 },
      { proof: "shots", review: "full" },
      // Shapes that the rules of the pick cannot give.
      { ...safeShape, proof: "output" },
      { ...jevShape, model: null },
      { ...jevShape, proofReason: "user" },
      { ...jevShape, proof: "shots", proofReason: "hold-path" },
      { ...jevShape, reviewReason: "hold-path" },
      // hold-path is only for a stored shape: a new shape with it is a 400, also with the full review.
      { ...jevShape, review: "full", reviewReason: "hold-path" },
      { ...jevShape, review: "full", reviewReason: "hold-path", reviewPaths: ["docs/adrs/0031.md"] },
      // review-path gives the full review with the matched paths, and a Jev answer has the review paths.
      { ...jevShape, reviewReason: "review-path", reviewPaths: ["a.ts"] },
      { ...jevShape, review: "full", reviewReason: "review-path" },
      { ...jevShape, reviewPaths: null },
      { ...jevShape, reviewPaths: ["a.ts"] },
      { ...safeShape, reviewPaths: [] },
      { ...jevShape, model: "" },
      // A Jev answer has the size limit, and no Jev answer has none.
      { ...jevShape, skimMaxLines: null },
      { ...safeShape, skimMaxLines: 50 },
      { ...jevShape, skimMaxLines: -1 },
    ]) {
      expect((await call("PATCH", `/runs/${run.id}`, { handoffShape })).status).toBe(400);
    }
    expect((await client.runs.get(run.id)).handoffShape).toBeNull();
  });
});

describe("Watch.fullHandoff", () => {
  it("is false on a new watch", async () => {
    const { client } = await setup();
    const { watch } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    expect(watch.fullHandoff).toBe(false);
    expect((await client.watches.get(watch.id)).fullHandoff).toBe(false);
  });

  it("POST /watches/:id/full-handoff sets and clears it, and the watch reads give it", async () => {
    const { client } = await setup();
    const { watch } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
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
    const { watch, run } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    await client.runs.update(run.id, { status: "done" });
    await client.watches.done(watch.id);
    expect((await client.watches.setFullHandoff(watch.id, { fullHandoff: true })).fullHandoff).toBe(true);
  });

  it("gives 400 for a body without a boolean, and 404 for a watch that does not exist", async () => {
    const { call, client } = await setup();
    const { watch } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    for (const body of [{}, { fullHandoff: "true" }, { fullHandoff: null }]) {
      expect((await call("POST", `/watches/${watch.id}/full-handoff`, body)).status).toBe(400);
    }
    expect((await call("POST", "/watches/nope/full-handoff", { fullHandoff: true })).status).toBe(404);
    expect((await client.watches.get(watch.id)).fullHandoff).toBe(false);
  });
});
