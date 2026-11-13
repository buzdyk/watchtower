import { describe, expect, it } from "vitest";
import { setup } from "./helpers.ts";

const GIB = 1024 ** 3;
const held = {
  minFree: 5 * GIB,
  disks: [
    { path: "/var/lib/docker", free: 2 * GIB, size: 100 * GIB, error: null },
    { path: "/", free: 40 * GIB, size: 100 * GIB, error: null },
  ],
  held: true,
};

describe("disk", () => {
  it("gives no report before the first one", async () => {
    const { client } = await setup();
    expect(await client.disk.get()).toEqual({ report: null });
  });

  it("stores the last report with the time of the API, and replaces it on the next", async () => {
    const { client } = await setup();
    const first = await client.disk.report(held);
    expect(first).toEqual({ report: { ...held, reportedAt: expect.any(String) } });
    expect(Date.parse(first.report!.reportedAt)).toBeLessThanOrEqual(Date.now());
    expect(await client.disk.get()).toEqual(first);

    await new Promise((resolve) => setTimeout(resolve, 5));
    const free = { ...held, disks: [{ ...held.disks[0]!, free: 30 * GIB }, held.disks[1]!], held: false };
    const second = await client.disk.report(free);
    expect(second.report).toEqual({ ...free, reportedAt: expect.any(String) });
    expect(second.report!.reportedAt > first.report!.reportedAt).toBe(true);
    expect(await client.disk.get()).toEqual(second);
  });

  it("keeps a disk that the runner could not read", async () => {
    const { client } = await setup();
    const report = {
      ...held,
      disks: [{ path: "/var/lib/docker", free: null, size: null, error: "ENOENT: no such file or directory" }],
      held: false,
    };
    expect((await client.disk.report(report)).report).toEqual({ ...report, reportedAt: expect.any(String) });
  });

  it("rejects a report that is not valid, and keeps the last one", async () => {
    const { call, client } = await setup();
    const first = await client.disk.report(held);
    const disk = held.disks[0]!;
    for (const body of [
      { ...held, disks: [] },
      { ...held, minFree: -1 },
      { ...held, disks: [{ ...disk, free: 1.5 }] },
      { ...held, disks: [{ ...disk, path: "" }] },
      { ...held, held: "yes" },
      {},
    ]) {
      expect((await call("PUT", "/disk", body)).status).toBe(400);
    }
    expect(await client.disk.get()).toEqual(first);
  });

  it("keeps one report for each team, and reads WT with no team", async () => {
    const { client } = await setup();
    const free = { ...held, held: false };
    const ns = await client.disk.report(free, { team: "NS" });
    const wt = await client.disk.report(held);
    expect(await client.disk.get({ team: "NS" })).toEqual(ns);
    expect(ns.report).toMatchObject(free);
    expect(await client.disk.get({ team: "WT" })).toEqual(wt);
    expect(await client.disk.get()).toEqual(wt);
    expect(await client.disk.get({ team: "OPS" })).toEqual({ report: null });
  });

  it("answers 400 for a team that is not a team key", async () => {
    const { call } = await setup();
    for (const team of ["wt", "W1", ""]) {
      expect((await call("GET", `/disk?team=${team}`)).status).toBe(400);
      expect((await call("PUT", `/disk?team=${team}`, held)).status).toBe(400);
    }
  });

  it("needs the token", async () => {
    const { call } = await setup();
    expect((await call("GET", "/disk", undefined, null)).status).toBe(401);
    expect((await call("PUT", "/disk", held, null)).status).toBe(401);
  });
});
