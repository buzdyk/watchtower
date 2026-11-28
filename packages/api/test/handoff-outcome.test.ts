import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  HANDOFF_SHAPE_NOT_SET,
  type HandoffOutcome,
  type HandoffShape,
  NOT_A_HANDOFF_RUN,
  RUN_IS_NOT_RUNNING,
  RUN_IS_STOPPED,
  RUN_TURN_OF_OTHER_RUNNER,
} from "@watchtower/contract";
import { runs } from "../src/db/schema.ts";
import { setup, prefixTeam } from "./helpers.ts";

const RUNNER_A = "00000000-0000-4000-8000-00000000000a";
const RUNNER_B = "00000000-0000-4000-8000-00000000000b";

const errorOf = (promise: Promise<unknown>) => promise.catch((e: unknown) => e);

type Client = Awaited<ReturnType<typeof setup>>["client"];

const jev = { model: "jev-latest@1.14.0", pOutput: 0.92, pLight: 0.85, outputThreshold: 0.8, lightThreshold: 0.8, skimMaxLines: 50, reviewPaths: [], codeLines: 40, testLines: 0, maxRounds: 2 };
const shapes = {
  shotsFull: { proof: "shots", proofReason: "no-jev", review: "full", reviewReason: "no-jev", model: null, pOutput: null, pLight: null, outputThreshold: null, lightThreshold: null, skimMaxLines: null, reviewPaths: null, codeLines: null, testLines: null, maxRounds: 2 },
  outputLight: { proof: "output", proofReason: "jev", review: "light", reviewReason: "jev", ...jev },
  outputSkim: { proof: "output", proofReason: "jev", review: "skim", reviewReason: "size", ...jev, pLight: 0.5 },
} satisfies Record<string, HandoffShape>;

// The outcome of each shape: the slice counts only in a full review, a shot-only count only in a shots proof.
const fullShots: HandoffOutcome = { sliceBlocking: 2, sliceNonBlocking: 4, regrillBlocking: 1, proofDefects: 2, shotOnlyDefects: 1, rounds: 2 };
const lightOutput: HandoffOutcome = { sliceBlocking: null, sliceNonBlocking: null, regrillBlocking: 0, proofDefects: 1, shotOnlyDefects: null, rounds: 0 };

// A new handoff run that runner A claimed, with the shape that the runner picked.
async function runningHandoff(client: Client, shape: HandoffShape | null = shapes.shotsFull, issue = "WT-1") {
  const { run } = await client.watches.create({ issue, kind: "handoff" }, { team: prefixTeam(issue) });
  expect(await client.runs.claim({ runner: RUNNER_A, team: "WT" })).toMatchObject({ id: run.id, status: "running" });
  if (shape) await client.runs.update(run.id, { handoffShape: shape, runner: RUNNER_A });
  return run;
}

describe("Run.handoffOutcome (ADR 0031)", () => {
  it("is null on a new handoff run, and a PATCH from the runner of the turn stores it, and the reads give it", async () => {
    const { client } = await setup();
    const run = await runningHandoff(client);
    expect((await client.runs.get(run.id)).handoffOutcome).toBeNull();
    const set = await client.runs.update(run.id, { handoffOutcome: fullShots, runner: RUNNER_A });
    expect(set).toMatchObject({ status: "running", handoffOutcome: fullShots });
    expect((await client.runs.get(run.id)).handoffOutcome).toEqual(fullShots);
    expect((await client.watches.get(run.watchId!)).runs.map((r) => r.handoffOutcome)).toEqual([fullShots]);
  });

  it("stores the outcome of a light output run, with the nulls of that shape", async () => {
    const { client } = await setup();
    const run = await runningHandoff(client, shapes.outputLight);
    expect((await client.runs.update(run.id, { handoffOutcome: lightOutput, runner: RUNNER_A })).handoffOutcome).toEqual(lightOutput);
  });

  it("takes a null shotOnlyDefects in a shots proof that took no shot", async () => {
    const { client } = await setup();
    const run = await runningHandoff(client);
    const noShot = { ...fullShots, shotOnlyDefects: null };
    expect((await client.runs.update(run.id, { handoffOutcome: noShot })).handoffOutcome).toEqual(noShot);
  });

  // The rounds of the run after its first review (WT-921), for the compare of WT-877. An outcome from before has no
  // rounds key: the reads give null. A write needs the rounds.
  it("stores the rounds of the run, reads an outcome with no rounds key with null, and refuses a PATCH with no rounds", async () => {
    const { call, client, db } = await setup();
    const run = await runningHandoff(client);
    const { rounds: _r, ...old } = fullShots;
    for (const handoffOutcome of [old, { ...fullShots, rounds: null }, { ...fullShots, rounds: -1 }]) {
      expect((await call("PATCH", `/runs/${run.id}`, { handoffOutcome })).status).toBe(400);
    }
    expect((await client.runs.update(run.id, { handoffOutcome: { ...fullShots, rounds: 5 }, runner: RUNNER_A })).handoffOutcome).toMatchObject({ rounds: 5 });
    await db.update(runs).set({ handoffOutcome: old as HandoffOutcome }).where(eq(runs.id, run.id));
    expect((await client.runs.get(run.id)).handoffOutcome).toEqual({ ...old, rounds: null });
    expect((await call("GET", `/runs/${run.id}`)).body.handoffOutcome).toStrictEqual({ ...old, rounds: null });
  });

  it("replaces the stored outcome on a second call with 200", async () => {
    const { client } = await setup();
    const run = await runningHandoff(client);
    await client.runs.update(run.id, { handoffOutcome: fullShots, runner: RUNNER_A });
    const second = { ...fullShots, regrillBlocking: 3 };
    expect((await client.runs.update(run.id, { handoffOutcome: second, runner: RUNNER_A })).handoffOutcome).toEqual(second);
    expect((await client.runs.get(run.id)).handoffOutcome).toEqual(second);
  });

  it("refuses an outcome on a run that is not a handoff run with 409 NOT_A_HANDOFF_RUN", async () => {
    const { client } = await setup();
    const { run } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    await client.runs.claim({ team: "WT" });
    const err = await errorOf(client.runs.update(run.id, { handoffOutcome: fullShots }));
    expect(err).toMatchObject({ status: 409, body: { error: NOT_A_HANDOFF_RUN } });
    expect((await client.runs.get(run.id)).handoffOutcome).toBeNull();
  });

  it("refuses an outcome on a handoff run with no shape with 409 HANDOFF_SHAPE_NOT_SET", async () => {
    const { client } = await setup();
    const run = await runningHandoff(client, null);
    const err = await errorOf(client.runs.update(run.id, { handoffOutcome: fullShots, runner: RUNNER_A }));
    expect(err).toMatchObject({ status: 409, body: { error: HANDOFF_SHAPE_NOT_SET } });
    expect(HANDOFF_SHAPE_NOT_SET).toBe("the run has no handoff shape");
    expect((await client.runs.get(run.id)).handoffOutcome).toBeNull();
  });

  it("checks an outcome against the shape of the same PATCH on a run with no shape, and stores both", async () => {
    const { client } = await setup();
    const run = await runningHandoff(client, null);
    const set = await client.runs.update(run.id, { handoffShape: shapes.shotsFull, handoffOutcome: fullShots, runner: RUNNER_A });
    expect(set).toMatchObject({ handoffShape: shapes.shotsFull, handoffOutcome: fullShots });
    expect(await client.runs.get(run.id)).toMatchObject({ handoffShape: shapes.shotsFull, handoffOutcome: fullShots });
  });

  it("refuses with 400 an outcome that does not fit the shape of the same PATCH on a run with no shape, and stores neither", async () => {
    const { client } = await setup();
    const run = await runningHandoff(client, null);
    const err = await errorOf(client.runs.update(run.id, { handoffShape: shapes.outputLight, handoffOutcome: fullShots, runner: RUNNER_A }));
    expect(err).toMatchObject({ status: 400 });
    expect(await client.runs.get(run.id)).toMatchObject({ handoffShape: null, handoffOutcome: null });
  });

  it("refuses an outcome on a stopped run with 409 RUN_IS_STOPPED", async () => {
    const { client } = await setup();
    const run = await runningHandoff(client);
    await client.runs.stop(run.id);
    const err = await errorOf(client.runs.update(run.id, { handoffOutcome: fullShots, runner: RUNNER_A }));
    expect(err).toMatchObject({ status: 409, body: { error: RUN_IS_STOPPED } });
    expect((await client.runs.get(run.id)).handoffOutcome).toBeNull();
  });

  it("refuses an outcome on a waiting or a done run with 409 RUN_IS_NOT_RUNNING", async () => {
    const { client } = await setup();
    const run = await runningHandoff(client);
    await client.runs.update(run.id, { status: "waiting" });
    expect(await errorOf(client.runs.update(run.id, { handoffOutcome: fullShots }))).toMatchObject({ status: 409, body: { error: RUN_IS_NOT_RUNNING } });
    await client.runs.update(run.id, { status: "done" });
    expect(await errorOf(client.runs.update(run.id, { handoffOutcome: fullShots }))).toMatchObject({ status: 409, body: { error: RUN_IS_NOT_RUNNING } });
    expect((await client.runs.get(run.id)).handoffOutcome).toBeNull();
  });

  it("refuses an outcome from the runner of an earlier turn with 409 RUN_TURN_OF_OTHER_RUNNER", async () => {
    const { client } = await setup();
    const run = await runningHandoff(client);
    await client.runs.interrupt(run.id, "No heartbeat.");
    await client.runs.update(run.id, { status: "running", runner: RUNNER_B });
    const err = await errorOf(client.runs.update(run.id, { handoffOutcome: fullShots, runner: RUNNER_A }));
    expect(err).toMatchObject({ status: 409, body: { error: RUN_TURN_OF_OTHER_RUNNER } });
    expect((await client.runs.get(run.id)).handoffOutcome).toBeNull();
  });

  it("refuses with 400 a full review with a null slice count, a light review with a slice count, and an output proof with a shot-only count", async () => {
    const { call, client } = await setup();
    const full = await runningHandoff(client);
    for (const handoffOutcome of [
      { ...fullShots, sliceBlocking: null },
      { ...fullShots, sliceNonBlocking: null },
      { ...fullShots, sliceBlocking: null, sliceNonBlocking: null },
    ]) {
      expect((await call("PATCH", `/runs/${full.id}`, { handoffOutcome })).status).toBe(400);
    }
    expect((await client.runs.get(full.id)).handoffOutcome).toBeNull();
    await client.runs.update(full.id, { status: "done" });

    const light = await runningHandoff(client, shapes.outputLight, "WT-2");
    for (const handoffOutcome of [
      { ...lightOutput, sliceBlocking: 0 },
      { ...lightOutput, sliceNonBlocking: 1 },
      { ...lightOutput, shotOnlyDefects: 0 },
    ]) {
      expect((await call("PATCH", `/runs/${light.id}`, { handoffOutcome })).status).toBe(400);
    }
    expect((await client.runs.get(light.id)).handoffOutcome).toBeNull();
  });

  // A skim review has no slice grill, as a light review (WT-825).
  it("stores the outcome of a skim run with null slice counts, and refuses with 400 a slice count or a shot-only count", async () => {
    const { call, client } = await setup();
    const skim = await runningHandoff(client, shapes.outputSkim);
    for (const handoffOutcome of [
      { ...lightOutput, sliceBlocking: 0 },
      { ...lightOutput, sliceNonBlocking: 1 },
      { ...lightOutput, sliceBlocking: 1, sliceNonBlocking: 0 },
      { ...lightOutput, shotOnlyDefects: 0 },
    ]) {
      const res = await call("PATCH", `/runs/${skim.id}`, { handoffOutcome });
      expect(res.status).toBe(400);
    }
    expect((await client.runs.get(skim.id)).handoffOutcome).toBeNull();
    const outcome = { ...lightOutput, regrillBlocking: 1 };
    expect((await client.runs.update(skim.id, { handoffOutcome: outcome, runner: RUNNER_A })).handoffOutcome).toEqual(outcome);
  });

  it("refuses with 400 a shotOnlyDefects above proofDefects, and an outcome that is not a HandoffOutcome", async () => {
    const { call, client } = await setup();
    const run = await runningHandoff(client);
    for (const handoffOutcome of [
      { ...fullShots, proofDefects: 1, shotOnlyDefects: 2 },
      null,
      { ...fullShots, regrillBlocking: -1 },
      { ...fullShots, proofDefects: null },
    ]) {
      expect((await call("PATCH", `/runs/${run.id}`, { handoffOutcome })).status).toBe(400);
    }
    expect((await client.runs.get(run.id)).handoffOutcome).toBeNull();
  });
});
