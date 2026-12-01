import { type Client, makeTeamToken } from "@watchtower/contract";
import { describe, expect, it, vi } from "vitest";
import { isChecksTeam, teamClient, teamFromEnv, teamIfSet } from "../src/team.ts";
import { fakeClient } from "./fakes.ts";

describe("teamFromEnv", () => {
  it("gives the team of WATCHTOWER_TEAM", () => {
    expect(teamFromEnv({ WATCHTOWER_TEAM: "WT" })).toBe("WT");
    expect(teamFromEnv({ WATCHTOWER_TEAM: "NS" })).toBe("NS");
  });

  it.each([[{}], [{ WATCHTOWER_TEAM: "" }]])("throws with no WATCHTOWER_TEAM (%o): the runner has no default team", (env) => {
    expect(() => teamFromEnv(env)).toThrow("WATCHTOWER_TEAM is not set, and WATCHTOWER_TOKEN is not a team token. Set WATCHTOWER_TEAM to the team key of the runner, for example WT.");
  });

  it.each(["wt", "W-T", "WT ", "WT-1", "12"])("throws on %j, which is not a team key of the contract", (value) => {
    expect(() => teamFromEnv({ WATCHTOWER_TEAM: value })).toThrow(`WATCHTOWER_TEAM must be a team key, such as WT, not ${JSON.stringify(value)}.`);
  });
});

describe("teamIfSet", () => {
  it("gives undefined with no WATCHTOWER_TEAM, and throws on a bad one", () => {
    expect(teamIfSet({})).toBeUndefined();
    expect(teamIfSet({ WATCHTOWER_TEAM: "NS" })).toBe("NS");
    expect(() => teamIfSet({ WATCHTOWER_TEAM: "ns" })).toThrow('WATCHTOWER_TEAM must be a team key, such as WT, not "ns".');
  });
});

// With a team token in WATCHTOWER_TOKEN, the team key is optional.
describe("the team of a team token", () => {
  const token = makeTeamToken({ team: "NS" });

  it("is the team when WATCHTOWER_TEAM is not set or empty", () => {
    expect(teamFromEnv({ WATCHTOWER_TOKEN: token })).toBe("NS");
    expect(teamFromEnv({ WATCHTOWER_TOKEN: token, WATCHTOWER_TEAM: "" })).toBe("NS");
    expect(teamIfSet({ WATCHTOWER_TOKEN: token })).toBe("NS");
  });

  it("keeps a WATCHTOWER_TEAM that is the team of the token", () => {
    expect(teamFromEnv({ WATCHTOWER_TOKEN: token, WATCHTOWER_TEAM: "NS" })).toBe("NS");
  });

  it("throws one line that names both teams when WATCHTOWER_TEAM is another team", () => {
    expect(() => teamFromEnv({ WATCHTOWER_TOKEN: token, WATCHTOWER_TEAM: "WT" })).toThrow(
      "WATCHTOWER_TEAM is WT, but WATCHTOWER_TOKEN is a team token of team NS.",
    );
  });

  it("is not read from the global token", () => {
    expect(teamIfSet({ WATCHTOWER_TOKEN: "global-secret" })).toBeUndefined();
    expect(teamFromEnv({ WATCHTOWER_TOKEN: "global-secret", WATCHTOWER_TEAM: "WT" })).toBe("WT");
  });
});

describe("isChecksTeam", () => {
  it("is true only for WT: only its runner records release checks, starts check runs and publishes (ADR 0033)", () => {
    expect(isChecksTeam("WT")).toBe(true);
    expect(isChecksTeam("NS")).toBe(false);
  });
});

describe("teamClient", () => {
  const lease = { runner: "0b9e0b52-2f4b-4d43-9a43-6c1c0c0f0a01", pid: 101 };
  const NS = { team: "NS" };

  it("sends the team on the lease, the drain, the runner, checkout, disk and stacks reports, and keeps the other options", async () => {
    const { fake, client } = fakeClient();
    // The fake client has no stacks routes.
    const stacks = { put: vi.fn(async () => ({}) as never), get: vi.fn(async () => ({}) as never) };
    const api = teamClient({ ...client, stacks } as unknown as Client, "NS");
    const runnerReport = { claimStop: null, usageLimit: null, repo: "buzdyk/hapsland", contract: "c1" };
    await api.runner.lease(lease, { timeoutMs: 1_000 });
    await api.runner.release({ runner: lease.runner }, { timeoutMs: 1_000 });
    // The team of the client replaces a team in the arguments.
    await api.runner.drain({ opsRunId: null, runner: lease.runner }, { team: "WT" });
    await api.runner.endDrain({ team: "WT" });
    await api.runner.endDrain({ team: "WT", since: "2026-10-26T10:00:00.000Z" });
    await api.runner.report(runnerReport);
    await api.runner.get();
    const checkout = { status: "current", base: "main", commit: "abc", behind: 0, reason: null } as const;
    await api.checkout.report(checkout);
    const disk = { minFree: 1, disks: [], held: false };
    await api.disk.report(disk);
    await api.stacks.put({ stacks: [] } as never);
    expect(fake.runner.lease).toHaveBeenCalledWith(lease, { timeoutMs: 1_000, team: "NS" });
    expect(fake.runner.release).toHaveBeenCalledWith({ runner: lease.runner }, { timeoutMs: 1_000, team: "NS" });
    expect(fake.runner.drain).toHaveBeenCalledWith({ opsRunId: null, runner: lease.runner }, NS);
    expect(fake.runner.endDrain).toHaveBeenCalledWith(NS);
    expect(fake.runner.endDrain).toHaveBeenCalledWith({ since: "2026-10-26T10:00:00.000Z", team: "NS" });
    expect(fake.runner.report).toHaveBeenCalledWith(runnerReport, NS);
    expect(fake.runner.get).toHaveBeenCalledWith(NS);
    expect(fake.checkout.report).toHaveBeenCalledWith(checkout, NS);
    expect(fake.disk.report).toHaveBeenCalledWith(disk, NS);
    expect(stacks.put).toHaveBeenCalledWith({ stacks: [] }, NS);
  });

  it("sends the team on the report of the supervisor, and keeps the other options", async () => {
    const { fake, client } = fakeClient();
    await teamClient(client, "NS").supervisor.report({ pid: 7 }, { team: "WT" });
    expect(fake.supervisor.report).toHaveBeenCalledWith({ pid: 7 }, NS);
  });

  it("sends the team on the claim, the wakeups and the run lists", async () => {
    const { fake, client } = fakeClient();
    const api = teamClient(client, "NS");
    await api.runs.claim({ runner: lease.runner });
    await api.wakeups.pending();
    await api.runs.list({ status: "running" });
    await api.runs.listReadable({ issue: "NS-4" });
    await api.runs.listReadable();
    expect(fake.runs.claim).toHaveBeenCalledWith({ runner: lease.runner, team: "NS" });
    expect(fake.wakeups.pending).toHaveBeenCalledWith(NS);
    expect(fake.runs.list).toHaveBeenCalledWith({ status: "running", team: "NS" });
    expect(fake.runs.listReadable.mock.calls).toEqual([[{ issue: "NS-4", team: "NS" }], [NS]]);
  });

  it("sends the team on the cursor, the blockers, the time of the sync and the sync status of the issues", async () => {
    const { fake, client } = fakeClient();
    const api = teamClient(client, "NS");
    await api.issues.cursor();
    await api.issues.setBlockers([]);
    await api.issues.synced();
    await api.issues.syncStatus();
    expect(fake.issues.cursor).toHaveBeenCalledWith(NS);
    expect(fake.issues.setBlockers).toHaveBeenCalledWith([], NS);
    expect(fake.issues.synced).toHaveBeenCalledWith(NS);
    expect(fake.issues.syncStatus).toHaveBeenCalledWith(NS);
  });

  // The route gives the sightings of the team of the sighting, so a sighting of NS with a key of its Linear team DEV comes.
  it("gives the pending hints of the team only: the extractions and the sightings by the route, not by the key of the issue", async () => {
    const { fake, client } = fakeClient();
    const sighting = (issue: string) => ({ sightingId: `s-${issue}`, issue, title: "T", description: "", updatedAt: "2026-10-28T10:00:00.000Z" });
    fake.sightings.pendingHints.mockResolvedValue([sighting("DEV-4")]);
    const api = teamClient(client, "NS");
    await api.extractions.pendingHints("extraction@v1");
    expect(fake.extractions.pendingHints).toHaveBeenCalledWith("extraction@v1", "NS");
    expect((await api.sightings.pendingHints()).map((p) => p.issue)).toEqual(["DEV-4"]);
    expect(fake.sightings.pendingHints).toHaveBeenCalledWith(NS);
  });

  it("sends the team on the unpublished releases of the publish check and on the waiting checks of the merged-PR poll", async () => {
    const { fake, client } = fakeClient();
    const api = teamClient(client, "WT");
    await api.releases.unpublished();
    await api.checks.waiting({ team: "NS" });
    expect(fake.releases.unpublished).toHaveBeenCalledWith({ team: "WT" });
    expect(fake.checks.waiting).toHaveBeenCalledWith({ team: "WT" });
  });

  it("puts the team of the runner over a team in the arguments", async () => {
    const { fake, client } = fakeClient();
    await teamClient(client, "NS").runs.claim({ team: "WT" });
    expect(fake.runs.claim).toHaveBeenCalledWith(NS);
  });

  it("sends the other calls as they are, also a call that a test changes after the wrap", async () => {
    const { fake, client } = fakeClient();
    const api = teamClient(client, "NS");
    await api.runs.get("r1");
    expect(fake.runs.get).toHaveBeenCalledWith("r1");
    const list = fake.runner.list;
    await api.runner.list();
    expect(list).toHaveBeenCalledWith();
  });
});
