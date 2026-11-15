import { RunnerState } from "@watchtower/contract";
import { CONTRACT_VERSION } from "@watchtower/contract/version";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { claimReport, fakeClient } from "./fakes.ts";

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
    const report = { claimStop: null, usageLimit: null, repo: null, contract: CONTRACT_VERSION, host: null, code: null, runner: "0b9e0b52-2f4b-4d43-9a43-6c1c0c0f0a01" };
    expect({ ...report, slots: null }).not.toEqual(claimReport({ claimStop: null, usageLimit: null }));
    expect({ ...report, slots: { maxRuns: 2, active: 0, forced: 0 } }).toEqual(claimReport({ claimStop: null, usageLimit: null }));
  });
});
