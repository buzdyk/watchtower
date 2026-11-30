import { ApiRequestError, RunnerState } from "@watchtower/contract";
import { CONTRACT_VERSION } from "@watchtower/contract/version";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { claimReport, fakeClient, run, serveRuns } from "./fakes.ts";

describe("fakeClient", () => {
  it("gives the runner state in the shape of the contract, with the drain record", async () => {
    const { fake } = fakeClient();
    expect(RunnerState.parse(await fake.runner.get()).drain).toBeNull();
    const report = await fake.runner.report({ claimStop: null, usageLimit: null, repo: null, contract: null }, { team: "NS" });
    expect(RunnerState.parse(report).team).toBe("NS");
    const drain = await fake.runner.drain({ opsRunId: null, runner: "0b9e0b52-2f4b-4d43-9a43-6c1c0c0f0a01" });
    expect(RunnerState.parse(await fake.runner.get()).drain).toEqual(drain);
    expect(z.array(RunnerState).parse(await fake.runner.list())).toHaveLength(2);
    await fake.runner.endDrain();
    expect(RunnerState.parse(await fake.runner.get()).drain).toBeNull();
    expect(fake.runner.drain).toHaveBeenCalledTimes(1);
    expect(fake.runner.endDrain).toHaveBeenCalledTimes(1);
  });

  it("drops the runner from the report and answers 409 to a report from a runner that does not hold the lease", async () => {
    const { fake } = fakeClient();
    const A = "0b9e0b52-2f4b-4d43-9a43-6c1c0c0f0a01";
    const B = "5d1f7c7e-8b0e-4f6e-b3a4-2d8f6a9c4b02";
    const input = { claimStop: null, usageLimit: null, repo: null, contract: null, runner: A };
    expect((await fake.runner.report(input)).report).not.toHaveProperty("runner");
    const { lease } = await fake.runner.lease({ runner: A, pid: 101 });
    expect((await fake.runner.report(input)).report).not.toHaveProperty("runner");
    await expect(fake.runner.report({ ...input, runner: B })).rejects.toMatchObject({ status: 409, raw: lease });
  });

  it("removes the drain record on endDrain with its since only", async () => {
    const { fake } = fakeClient();
    const drain = await fake.runner.drain({ opsRunId: null, runner: "0b9e0b52-2f4b-4d43-9a43-6c1c0c0f0a01" });
    await fake.runner.endDrain({ since: "2000-01-01T00:00:00.000Z" });
    expect((await fake.runner.get()).drain).toEqual(drain);
    await fake.runner.endDrain({ since: drain.since });
    expect((await fake.runner.get()).drain).toBeNull();
  });
});

describe("claimReport", () => {
  it("needs the turns of the slots: a report with no slots does not match", () => {
    const report = { claimStop: null, usageLimit: null, repo: null, contract: CONTRACT_VERSION, host: null, code: null, openPrs: null, targetRepo: null, linear: null, runner: "0b9e0b52-2f4b-4d43-9a43-6c1c0c0f0a01" };
    expect({ ...report, slots: null }).not.toEqual(claimReport({ claimStop: null, usageLimit: null }));
    expect({ ...report, slots: { maxRuns: 2, active: 0, forced: 0, chats: 0 } }).toEqual(claimReport({ claimStop: null, usageLimit: null }));
  });
});

describe("serveRuns", () => {
  // A running run of a kind that is newer than this runner.
  const at = new Date(0).toISOString();
  const newer = { ...run({ id: "newer", lastHeartbeatAt: at, claimedAt: at, status: "running" }), kind: "deploy" };

  it("serves the rows as the api does: a 404 for a run that is not there, a strict list, and the issue filter", async () => {
    const { fake } = fakeClient();
    serveRuns(fake, [newer]);
    const gone = await fake.runs.get("gone").catch((err: unknown) => err);
    expect(gone).toBeInstanceOf(ApiRequestError);
    expect((gone as ApiRequestError).status).toBe(404);
    await expect(fake.runs.list({ status: "running" })).rejects.toThrow();
    expect(await fake.runs.listReadable({ issue: "WT-99" })).toEqual({ runs: [], unreadable: [] });
  });
});
