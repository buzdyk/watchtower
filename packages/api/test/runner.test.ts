import { describe, expect, it } from "vitest";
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
    const { client } = setup();
    expect(await client.runner.get()).toEqual({ report: null });
  });

  it("stores the last report with the time of the API, and replaces it on the next", async () => {
    const { client } = setup();
    const first = await client.runner.report(stopped);
    expect(first).toEqual({ report: { ...stopped, reportedAt: expect.any(String) } });
    expect(Date.parse(first.report!.reportedAt)).toBeLessThanOrEqual(Date.now());
    expect(await client.runner.get()).toEqual(first);

    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = await client.runner.report({ claimStop: null });
    expect(second.report).toEqual({ claimStop: null, reportedAt: expect.any(String) });
    expect(second.report!.reportedAt > first.report!.reportedAt).toBe(true);
    expect(await client.runner.get()).toEqual(second);
  });

  it("rejects a report that is not valid, and keeps the last one", async () => {
    const { call, client } = setup();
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
    const { call } = setup();
    expect((await call("GET", "/runner", undefined, null)).status).toBe(401);
    expect((await call("PUT", "/runner", stopped, null)).status).toBe(401);
  });
});
