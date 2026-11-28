import { describe, expect, it } from "vitest";
import { DEFAULT_TEAM_SETTINGS, RUN_IS_NOT_RUNNING, RUN_TURN_OF_OTHER_RUNNER } from "@watchtower/contract";
import { agentRun, setup } from "./helpers.ts";

// The settings version that the turn of a run loaded (WT-954, ADR 0036): the same writes as bundleVersionId.
describe("the settings version of a run", () => {
  const RUNNER = "00000000-0000-4000-8000-000000000001";
  const OTHER = "00000000-0000-4000-8000-000000000002";

  type Setup = Awaited<ReturnType<typeof setup>>;

  // The ids of versions 1 (the seed) and 2 of the WT settings.
  async function versionIds(call: Setup["call"]) {
    const res = await call("POST", "/teams/WT/settings/versions", {
      base: 1,
      note: "models",
      settings: { ...DEFAULT_TEAM_SETTINGS, runModels: { dev: { model: "claude-opus-5-5", effort: "high" } } },
    });
    expect(res.status).toBe(201);
    const [v2, v1] = (await call("GET", "/teams/WT/settings/versions")).body as { id: string }[];
    return { v1: v1!.id, v2: v2!.id };
  }

  // A run that the runner claimed: the first turn starts with the claim, with no change to running.
  async function claimedRun(client: Setup["client"]) {
    const { run } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    const claimed = await client.runs.claim({ runner: RUNNER, team: "WT" });
    expect(claimed?.id).toBe(run.id);
    return claimed!;
  }

  it("a change to running with settingsVersionId: the run holds it, and a change to running without it sets it null", async () => {
    const { call, client } = await setup();
    const { v1, v2 } = await versionIds(call);
    const run = await agentRun(client, "WT-1");
    expect(run).toMatchObject({ settingsVersionId: null, settingsVersion: null });
    await client.runs.update(run.id, { status: "waiting" });
    const running = await client.runs.update(run.id, { status: "running", settingsVersionId: v1 });
    expect(running).toMatchObject({ settingsVersionId: v1, settingsVersion: { team: "WT", number: 1 } });
    // The change to waiting keeps it.
    await client.runs.update(run.id, { status: "waiting" });
    expect((await client.runs.get(run.id)).settingsVersionId).toBe(v1);
    expect((await client.runs.update(run.id, { status: "running", settingsVersionId: v2 })).settingsVersion).toEqual({ team: "WT", number: 2 });
    await client.runs.update(run.id, { status: "waiting" });
    // A turn of a team with no settings version.
    expect(await client.runs.update(run.id, { status: "running", settingsVersionId: null })).toMatchObject({ settingsVersionId: null, settingsVersion: null });
    await client.runs.update(run.id, { status: "waiting" });
    expect(await client.runs.update(run.id, { status: "running" })).toMatchObject({ settingsVersionId: null, settingsVersion: null });
  });

  it("each run read joins settingsVersion: the list, the watch and the in-progress list", async () => {
    const { call, client } = await setup();
    const { v2 } = await versionIds(call);
    const loaded = await agentRun(client, "WT-1");
    const none = await agentRun(client, "WT-2");
    await client.runs.update(loaded.id, { status: "waiting" });
    await client.runs.update(loaded.id, { status: "running", settingsVersionId: v2 });
    const version = { team: "WT", number: 2 };
    expect((await client.runs.get(loaded.id)).settingsVersion).toEqual(version);
    const list = await client.runs.list();
    expect(list.find((r) => r.id === loaded.id)!.settingsVersion).toEqual(version);
    expect(list.find((r) => r.id === none.id)!.settingsVersion).toBeNull();
    expect((await client.watches.get(loaded.watchId!)).runs.map((r) => r.settingsVersion)).toEqual([version]);
    const inProgress = await client.inProgress.list();
    expect(inProgress.find((w) => w.id === loaded.watchId)!.latestRun!.settingsVersion).toEqual(version);
    expect(inProgress.find((w) => w.id === none.watchId)!.latestRun!.settingsVersion).toBeNull();
  });

  it("settingsVersionId of a version that does not exist gives 400, and the run does not change", async () => {
    const { call, client } = await setup();
    const run = await agentRun(client, "WT-1");
    await client.runs.update(run.id, { status: "waiting" });
    const res = await call("PATCH", `/runs/${run.id}`, { status: "running", settingsVersionId: "nope" });
    expect(res.status).toBe(400);
    expect(await client.runs.get(run.id)).toMatchObject({ status: "waiting", settingsVersionId: null });
  });

  it("settingsVersionId with a status other than running, or with no status and no runner, gives 400", async () => {
    const { call, client } = await setup();
    const { v2 } = await versionIds(call);
    const run = await agentRun(client, "WT-1");
    expect((await call("PATCH", `/runs/${run.id}`, { status: "waiting", settingsVersionId: v2 })).status).toBe(400);
    expect((await call("PATCH", `/runs/${run.id}`, { settingsVersionId: v2 })).status).toBe(400);
    expect((await client.runs.get(run.id)).settingsVersionId).toBeNull();
  });

  it("the claim sets settingsVersionId null, and the runner of the turn then sets it with setBundle", async () => {
    const { call, client } = await setup();
    const { v1, v2 } = await versionIds(call);
    await call("POST", "/bundles", { name: "wt" });
    const bundle = (await call("POST", "/bundles/wt/versions", { base: null, note: "", files: [{ path: "a.md", content: "a", executable: false }] })).body as {
      id: string;
    };
    const claimed = await claimedRun(client);
    expect(claimed).toMatchObject({ settingsVersionId: null, settingsVersion: null });
    const held = await client.runs.setBundle(claimed.id, { bundleVersionId: bundle.id, settingsVersionId: v1, runner: RUNNER });
    expect(held).toMatchObject({ status: "running", bundleVersionId: bundle.id, settingsVersionId: v1, settingsVersion: { team: "WT", number: 1 } });
    // A write of the settings version alone keeps the bundle version.
    const next = await client.runs.update(claimed.id, { settingsVersionId: v2, runner: RUNNER });
    expect(next).toMatchObject({ bundleVersionId: bundle.id, settingsVersionId: v2 });
    // Back to the queue and a new claim: the version of the earlier turn does not stay.
    await client.runs.update(claimed.id, { status: "queued" });
    const again = await client.runs.claim({ runner: RUNNER, team: "WT" });
    expect(again).toMatchObject({ id: claimed.id, settingsVersionId: null, settingsVersion: null });
  });

  it("a write of settingsVersionId alone from another runner, or on a run that is not running, gives 409", async () => {
    const { call, client } = await setup();
    const { v1 } = await versionIds(call);
    const claimed = await claimedRun(client);
    let res = await call("PATCH", `/runs/${claimed.id}`, { settingsVersionId: v1, runner: OTHER });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe(RUN_TURN_OF_OTHER_RUNNER);
    await client.runs.update(claimed.id, { status: "waiting", runner: RUNNER });
    res = await call("PATCH", `/runs/${claimed.id}`, { settingsVersionId: v1, runner: RUNNER });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe(RUN_IS_NOT_RUNNING);
    expect((await client.runs.get(claimed.id)).settingsVersionId).toBeNull();
  });
});
