import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { RunKind } from "@watchtower/contract";
import { runs, watches } from "../src/db/schema.ts";
import { setup } from "./helpers.ts";

type Setup = Awaited<ReturnType<typeof setup>>;

// A queued run of the kind in its own watch of WT, written to the store. Each run is a millisecond newer than the last.
let tick = Date.parse("2026-11-15T01:00:00.000Z");
async function queued({ db }: Setup, kind: RunKind, { forced = false } = {}) {
  const at = new Date(tick++).toISOString();
  const watchId = randomUUID();
  const issue = `WT-${tick % 100_000}`;
  await db.insert(watches).values({ id: watchId, issue, team: "WT", createdAt: at });
  const id = randomUUID();
  await db.insert(runs).values({ id, watchId, issue, kind, prompt: "", status: "queued", createdAt: at, updatedAt: at, statusAt: at, forcedAt: forced ? at : null });
  return id;
}

// The runner sends skipDev while the team is at its limit of open PRs (max_open_prs, WT-924).
describe("POST /runs/claim with skipDev", () => {
  it("skips a dev run that is not forced, and claims the handoff, merge, answer and check runs", async () => {
    const t = await setup();
    const dev = await queued(t, "dev");
    const others = [];
    for (const kind of ["handoff", "merge", "answer", "check"] as const) others.push(await queued(t, kind));
    for (const id of others) expect(await t.client.runs.claim({ team: "WT", skipDev: true })).toMatchObject({ id, status: "running" });
    expect(await t.client.runs.claim({ team: "WT", skipDev: true })).toBeNull();
    expect((await t.client.runs.get(dev)).status).toBe("queued");
    // Under the limit, the runner sends no skipDev: the claim gives the dev run.
    expect(await t.client.runs.claim({ team: "WT" })).toMatchObject({ id: dev, status: "running" });
  });

  it("claims a forced dev run", async () => {
    const t = await setup();
    await queued(t, "dev");
    const forced = await queued(t, "dev", { forced: true });
    expect(await t.client.runs.claim({ team: "WT", skipDev: true })).toMatchObject({ id: forced, status: "running" });
    expect(await t.client.runs.claim({ team: "WT", skipDev: true })).toBeNull();
  });

  it("takes skipDev=true in the query", async () => {
    const t = await setup();
    await queued(t, "dev");
    expect(await t.call("POST", "/runs/claim?team=WT&skipDev=true")).toEqual({ status: 204, body: null });
    expect((await t.call("POST", "/runs/claim?team=WT&skipDev=no")).status).toBe(400);
  });
});
