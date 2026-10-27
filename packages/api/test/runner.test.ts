import { describe, expect, it } from "vitest";
import type { RunnerState } from "@watchtower/contract";
import { setup } from "./helpers.ts";

const stopped = {
  claimStop: {
    reason: "The claimed run without an ID does not parse: id: expected string",
    since: "2026-10-26T09:00:00.000Z",
    retryAt: "2026-10-26T09:01:00.000Z",
  },
};

describe("runner", () => {
  it("gives no report before the first one", async () => {
    const { client } = await setup();
    expect(await client.runner.get()).toEqual({ report: null });
  });

  it("stores the last report with the time of the API, and replaces it on the next", async () => {
    const { call, client } = await setup();
    const before = Date.now();
    // A reportedAt in the body does not set the time.
    const put = await call("PUT", "/runner", { ...stopped, reportedAt: "2000-01-01T00:00:00.000Z" });
    const after = Date.now();
    expect(put.status).toBe(200);
    const first = put.body as RunnerState;
    expect(first).toEqual({ report: { ...stopped, reportedAt: expect.any(String) } });
    expect(first.report!.reportedAt).not.toBe("2000-01-01T00:00:00.000Z");
    expect(Date.parse(first.report!.reportedAt)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(first.report!.reportedAt)).toBeLessThanOrEqual(after);
    expect(await client.runner.get()).toEqual(first);

    // The wait makes the time of the next report later than the first.
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = await client.runner.report({ claimStop: null });
    expect(second.report).toEqual({ claimStop: null, reportedAt: expect.any(String) });
    expect(second.report!.reportedAt > first.report!.reportedAt).toBe(true);
    expect(await client.runner.get()).toEqual(second);
  });

  it("rejects a report that is not valid, and keeps the last one", async () => {
    const { call, client } = await setup();
    const first = await client.runner.report(stopped);
    const stop = stopped.claimStop;
    for (const body of [
      { claimStop: { ...stop, reason: "" } },
      { claimStop: { ...stop, retryAt: "soon" } },
      { claimStop: { reason: stop.reason } },
      {},
    ]) {
      expect((await call("PUT", "/runner", body)).status).toBe(400);
    }
    expect(await client.runner.get()).toEqual(first);
  });

  it("needs the token", async () => {
    const { call } = await setup();
    expect((await call("GET", "/runner", undefined, null)).status).toBe(401);
    expect((await call("PUT", "/runner", stopped, null)).status).toBe(401);
  });
});
