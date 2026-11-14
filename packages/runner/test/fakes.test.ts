import { RunnerState } from "@watchtower/contract";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { fakeClient } from "./fakes.ts";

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
});
