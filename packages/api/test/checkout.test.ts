import { describe, expect, it } from "vitest";
import { setup } from "./helpers.ts";

const skipped = {
  status: "skipped" as const,
  base: "main",
  commit: "abc1234def5678",
  behind: 3,
  reason: "the checkout has uncommitted changes",
};

describe("checkout", () => {
  it("gives no report before the first one", async () => {
    const { client } = await setup();
    expect(await client.checkout.get({ team: "WT" })).toEqual({ report: null });
  });

  it("stores the last report with the time of the API, and replaces it on the next", async () => {
    const { client } = await setup();
    const first = await client.checkout.report(skipped, { team: "WT" });
    expect(first).toEqual({ report: { ...skipped, reportedAt: expect.any(String) } });
    expect(Date.parse(first.report!.reportedAt)).toBeLessThanOrEqual(Date.now());
    expect(await client.checkout.get({ team: "WT" })).toEqual(first);

    await new Promise((resolve) => setTimeout(resolve, 5));
    const current = { status: "current" as const, base: "main", commit: "fed4321", behind: 0, reason: null };
    const second = await client.checkout.report(current, { team: "WT" });
    expect(second.report).toEqual({ ...current, reportedAt: expect.any(String) });
    expect(second.report!.reportedAt > first.report!.reportedAt).toBe(true);
    expect(await client.checkout.get({ team: "WT" })).toEqual(second);
  });

  it("keeps a report with no commit and no count", async () => {
    const { client } = await setup();
    const report = { ...skipped, commit: null, behind: null, reason: "fatal: not a git repository" };
    expect((await client.checkout.report(report, { team: "WT" })).report).toEqual({ ...report, reportedAt: expect.any(String) });
  });

  it("rejects a report that is not valid, and keeps the last one", async () => {
    const { call, client } = await setup();
    const first = await client.checkout.report(skipped, { team: "WT" });
    for (const body of [{ ...skipped, status: "pulled" }, { ...skipped, behind: -1 }, { ...skipped, behind: 3000000000 }, { ...skipped, base: "" }, {}]) {
      expect((await call("PUT", "/checkout?team=WT", body)).status).toBe(400);
    }
    expect(await client.checkout.get({ team: "WT" })).toEqual(first);
  });

  it("keeps one report for each team, and reads WT with no team", async () => {
    const { client } = await setup();
    const current = { status: "current" as const, base: "main", commit: "fed4321", behind: 0, reason: null };
    const ns = await client.checkout.report(current, { team: "NS" });
    const wt = await client.checkout.report(skipped, { team: "WT" });
    expect(await client.checkout.get({ team: "NS" })).toEqual(ns);
    expect(ns.report).toMatchObject(current);
    expect(await client.checkout.get({ team: "WT" })).toEqual(wt);
    expect(await client.checkout.get({ team: "WT" })).toEqual(wt);
    expect(await client.checkout.get({ team: "OPS" })).toEqual({ report: null });
  });

  it("answers 400 for a team that is not a team key", async () => {
    const { call } = await setup();
    for (const team of ["wt", "1W", ""]) {
      expect((await call("GET", `/checkout?team=${team}`)).status).toBe(400);
      expect((await call("PUT", `/checkout?team=${team}`, skipped)).status).toBe(400);
    }
  });

  it("needs the token", async () => {
    const { call } = await setup();
    expect((await call("GET", "/checkout?team=WT", undefined, null)).status).toBe(401);
    expect((await call("PUT", "/checkout?team=WT", skipped, null)).status).toBe(401);
  });
});
