import { type DiskSpace, ReportDisk } from "@watchtower/contract";
import { describe, expect, it, vi } from "vitest";
import { createDisk, type DiskPort, GIB, lowDisks, minFreeFromEnv } from "../src/disk.ts";
import { createRunner } from "../src/runner.ts";
import {
  draft,
  draftDoc,
  extraction,
  fakeClient,
  fakeGitHub,
  fakeLinear,
  fakeQuery,
  fakeWorktrees,
  init,
  result,
  run,
  wakeup,
} from "./fakes.ts";

const MIN_FREE = 5 * GIB;
const space = (path: string, free: number | null, error: string | null = null): DiskSpace => ({
  path,
  free,
  size: free === null ? null : 100 * GIB,
  error,
});
const roomy = [space("/var/lib/docker", 40 * GIB), space("/", 30 * GIB)];
const full = [space("/var/lib/docker", 2 * GIB), space("/", 30 * GIB)];

describe("createDisk", () => {
  it("reads the free and the whole size of each path, in bytes", async () => {
    const statfs = vi.fn(async (path: string) =>
      path === "/" ? { bsize: 4096, blocks: 1000, bavail: 250 } : { bsize: 1024, blocks: 10, bavail: 0 },
    );
    const disk = createDisk({ minFree: MIN_FREE, statfs });
    expect(disk.minFree).toBe(MIN_FREE);
    expect(await disk.check()).toEqual([
      { path: "/var/lib/docker", free: 0, size: 10 * 1024, error: null },
      { path: "/", free: 250 * 4096, size: 1000 * 4096, error: null },
    ]);
  });

  it("gives the error of a path that it cannot read, and reads the other paths", async () => {
    const statfs = vi.fn(async (path: string) => {
      if (path === "/var/lib/docker") throw new Error("ENOENT: no such file or directory, statfs '/var/lib/docker'");
      return { bsize: 4096, blocks: 1000, bavail: 250 };
    });
    expect(await createDisk({ minFree: MIN_FREE, statfs }).check()).toEqual([
      { path: "/var/lib/docker", free: null, size: null, error: "ENOENT: no such file or directory, statfs '/var/lib/docker'" },
      { path: "/", free: 250 * 4096, size: 1000 * 4096, error: null },
    ]);
  });

  it("reads the real disk of / with the statfs of node", async () => {
    const [root] = await createDisk({ minFree: 0, paths: ["/"] }).check();
    expect(root!.error).toBeNull();
    expect(root!.size).toBeGreaterThan(0);
  });
});

describe("lowDisks", () => {
  it("gives the disks below the limit, and not a disk at the limit or one that it could not read", () => {
    const disks = [space("/a", MIN_FREE - 1), space("/b", MIN_FREE), space("/c", null, "EACCES")];
    expect(lowDisks(disks, MIN_FREE)).toEqual([disks[0]]);
  });
});

describe("minFreeFromEnv", () => {
  it("is 5 GiB without the variable, or with an empty one", () => {
    expect(minFreeFromEnv({})).toBe(5 * GIB);
    expect(minFreeFromEnv({ WATCHTOWER_DISK_MIN_FREE_GIB: " " })).toBe(5 * GIB);
  });

  it("reads GiB, also a part of one, and 0", () => {
    expect(minFreeFromEnv({ WATCHTOWER_DISK_MIN_FREE_GIB: "20" })).toBe(20 * GIB);
    expect(minFreeFromEnv({ WATCHTOWER_DISK_MIN_FREE_GIB: "0.5" })).toBe(GIB / 2);
    expect(minFreeFromEnv({ WATCHTOWER_DISK_MIN_FREE_GIB: "0" })).toBe(0);
  });

  it.each(["-1", "five", "5GB", "Infinity", "1e7", "1e300"])("rejects %s", (value) => {
    expect(() => minFreeFromEnv({ WATCHTOWER_DISK_MIN_FREE_GIB: value })).toThrow(
      "WATCHTOWER_DISK_MIN_FREE_GIB must be a number of GiB, from 0 to 8388607.",
    );
  });

  it("gives a limit that the report accepts, also the largest limit", () => {
    const largest = Math.floor(Number.MAX_SAFE_INTEGER / GIB);
    const minFree = minFreeFromEnv({ WATCHTOWER_DISK_MIN_FREE_GIB: String(largest) });
    expect(() => ReportDisk.parse({ minFree, disks: roomy, held: false })).not.toThrow();
    expect(() => minFreeFromEnv({ WATCHTOWER_DISK_MIN_FREE_GIB: String(largest + 1) })).toThrow();
  });
});

function setup(disks: DiskSpace[] | (() => Promise<DiskSpace[]>)) {
  const { fake, client } = fakeClient();
  fake.runs.get.mockImplementation(async (id: string) =>
    run({ id, kind: "scoping", status: "waiting", sdkSessionId: "sdk-1", worktree: "/repo", lastHeartbeatAt: run().createdAt }),
  );
  const q = fakeQuery(async function* () {
    yield init("sdk-1");
    yield result();
  });
  const linear = fakeLinear();
  const logs: string[] = [];
  const clock = { now: 0 };
  const disk: DiskPort & { check: ReturnType<typeof vi.fn<DiskPort["check"]>> } = {
    minFree: MIN_FREE,
    check: vi.fn<DiskPort["check"]>(typeof disks === "function" ? disks : async () => disks),
  };
  const runner = createRunner({
    client,
    query: q.query,
    toolset: q.toolset,
    linear,
    github: fakeGitHub(),
    worktrees: fakeWorktrees(),
    disk,
    diskReportMs: 60_000,
    log: (line) => logs.push(line),
    now: () => clock.now,
  });
  return { fake, runner, calls: q.calls, linear, logs, clock, disk };
}

describe("the disks of the runner", () => {
  it("claims no run while a disk is below the limit, and reports the hold", async () => {
    const { fake, runner, calls, logs } = setup(full);
    await runner.claim();
    await runner.stop();
    expect(fake.runs.claim).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
    expect(fake.disk.report).toHaveBeenCalledExactlyOnceWith({ minFree: MIN_FREE, disks: full, held: true });
    expect(logs).toEqual([
      "disk: /var/lib/docker has 2.0 GiB free, less than 5.0 GiB. The runner claims no run and resumes no run until the disk has space.",
    ]);
  });

  it("claims when each disk has space, and reports the disks", async () => {
    const { fake, runner } = setup(roomy);
    await runner.claim();
    await runner.stop();
    expect(fake.runs.claim).toHaveBeenCalled();
    expect(fake.disk.report).toHaveBeenCalledExactlyOnceWith({ minFree: MIN_FREE, disks: roomy, held: false });
  });

  it("holds nothing for a disk that it cannot read, and reports and logs the error", async () => {
    const disks = [space("/var/lib/docker", null, "EACCES: permission denied"), space("/", 30 * GIB)];
    const { fake, runner, logs } = setup(disks);
    await runner.claim();
    await runner.stop();
    expect(fake.runs.claim).toHaveBeenCalled();
    expect(fake.disk.report).toHaveBeenCalledWith({ minFree: MIN_FREE, disks, held: false });
    expect(logs).toEqual(["disk: cannot read /var/lib/docker: EACCES: permission denied"]);
  });

  it("holds nothing when the check throws", async () => {
    const { fake, runner, logs } = setup(async () => {
      throw new Error("boom");
    });
    await runner.claim();
    await runner.stop();
    expect(fake.runs.claim).toHaveBeenCalled();
    expect(fake.disk.report).not.toHaveBeenCalled();
    expect(logs).toEqual(["disk: Error: boom"]);
  });

  it("resumes no run on a wakeup while a disk is low, and keeps the wakeup", async () => {
    const { fake, runner, calls } = setup(full);
    fake.wakeups.pending.mockResolvedValue([
      wakeup(),
      wakeup({ id: "w2", reason: "chat-reply", refId: "m1" }),
      wakeup({ id: "w3", reason: "runner-restarted", refId: "run1" }),
    ]);
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(fake.runs.get).not.toHaveBeenCalled();
    expect(fake.wakeups.ack).not.toHaveBeenCalled();
    await runner.stop();
  });

  it("files an extraction while a disk is low: the filing writes only to Linear", async () => {
    const { fake, runner, linear } = setup(full);
    fake.extractions.get.mockResolvedValueOnce(extraction());
    fake.wakeups.pending.mockResolvedValueOnce([wakeup(), wakeup({ id: "wk1", reason: "file-extraction", refId: "e1" })]);
    await runner.poll();
    await runner.idle();
    expect(linear.createIssue).toHaveBeenCalledTimes(1);
    expect(fake.wakeups.ack).toHaveBeenCalledExactlyOnceWith("wk1");
    await runner.stop();
  });

  it("does not read the disks on a poll with no wakeup that starts a turn", async () => {
    const { fake, runner, disk } = setup(full);
    fake.extractions.get.mockResolvedValueOnce(extraction());
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ id: "wk1", reason: "file-extraction", refId: "e1" })]);
    await runner.poll();
    await runner.stop();
    expect(disk.check).not.toHaveBeenCalled();
  });

  it("resumes the run on the next poll when the disk has space again, and logs the end of the hold once", async () => {
    let disks = full;
    const { fake, runner, calls, logs } = setup(async () => disks);
    fake.wakeups.pending.mockResolvedValue([wakeup()]);
    await runner.poll();
    await runner.poll();
    expect(calls).toHaveLength(0);
    disks = roomy;
    fake.wakeups.pending.mockResolvedValueOnce([wakeup()]).mockResolvedValue([]);
    await runner.poll();
    await runner.idle();
    expect(calls).toHaveLength(1);
    expect(fake.wakeups.ack).toHaveBeenCalledWith("w1");
    await runner.claim();
    await runner.stop();
    expect(logs.filter((l) => l.startsWith("disk:"))).toEqual([
      expect.stringContaining("/var/lib/docker has 2.0 GiB free"),
      "disk: no disk is below the limit. Runs start again.",
    ]);
  });

  it("reports a change of the hold at once, and the same state at most once each diskReportMs", async () => {
    let disks = roomy;
    const { fake, runner, clock } = setup(async () => disks);
    await runner.claim();
    clock.now = 59_999;
    disks = [space("/var/lib/docker", 39 * GIB), space("/", 30 * GIB)];
    await runner.claim();
    expect(fake.disk.report).toHaveBeenCalledTimes(1);
    clock.now = 60_000;
    await runner.claim();
    expect(fake.disk.report).toHaveBeenCalledTimes(2);
    expect(fake.disk.report).toHaveBeenLastCalledWith({ minFree: MIN_FREE, disks, held: false });
    clock.now = 60_001;
    disks = full;
    await runner.claim();
    await runner.stop();
    expect(fake.disk.report).toHaveBeenCalledTimes(3);
    expect(fake.disk.report).toHaveBeenLastCalledWith({ minFree: MIN_FREE, disks: full, held: true });
  });

  it("logs the report error and goes on", async () => {
    const { fake, runner, logs } = setup(roomy);
    fake.disk.report.mockRejectedValueOnce(new Error("api down"));
    await runner.claim();
    await runner.stop();
    expect(fake.runs.claim).toHaveBeenCalled();
    expect(logs).toEqual(["disk: report failed: Error: api down"]);
  });

  it("logs the same report error once while the api is down, and again after a report that works", async () => {
    const { fake, runner, clock, logs } = setup(full);
    fake.disk.report
      .mockRejectedValueOnce(new Error("api down"))
      .mockRejectedValueOnce(new Error("api down"))
      .mockImplementationOnce(async (input) => ({ report: { ...input, reportedAt: "2026-10-26T00:00:00.000Z" } }))
      .mockRejectedValueOnce(new Error("api down"));
    for (const t of [0, 1000, 2000, 62_000]) {
      clock.now = t;
      await runner.claim();
      await runner.idle();
    }
    await runner.stop();
    expect(fake.disk.report).toHaveBeenCalledTimes(4);
    expect(logs.filter((l) => l.startsWith("disk: report failed"))).toEqual([
      "disk: report failed: Error: api down",
      "disk: report failed: Error: api down",
    ]);
  });

  it("does not say that a disk has space when the low disk becomes one that it cannot read", async () => {
    let disks = full;
    const { runner, logs } = setup(async () => disks);
    await runner.claim();
    disks = [space("/var/lib/docker", null, "EIO: i/o error"), space("/", 30 * GIB)];
    await runner.claim();
    await runner.stop();
    expect(logs).toEqual([
      expect.stringContaining("/var/lib/docker has 2.0 GiB free"),
      "disk: no disk is below the limit. Runs start again.",
      "disk: cannot read /var/lib/docker: EIO: i/o error",
    ]);
  });

  it("reports a hold again on the next check when its report failed", async () => {
    let disks = roomy;
    const { fake, runner, clock, logs } = setup(async () => disks);
    await runner.claim();
    disks = full;
    fake.disk.report.mockRejectedValueOnce(new Error("api down"));
    await runner.claim();
    await runner.idle();
    expect(fake.disk.report).toHaveBeenCalledTimes(2);
    clock.now = 1000;
    await runner.claim();
    await runner.stop();
    expect(fake.disk.report).toHaveBeenCalledTimes(3);
    expect(fake.disk.report).toHaveBeenLastCalledWith({ minFree: MIN_FREE, disks: full, held: true });
    expect(logs.filter((l) => l.includes("claims no run"))).toHaveLength(1);
  });

  it("publishes a scoping-complete wakeup while a disk is low", async () => {
    const { fake, runner, disk } = setup(full);
    fake.drafts.get.mockResolvedValue(draft({ docs: [draftDoc({ publishedAt: "2026-10-22T09:00:00.000Z" })] }));
    fake.wakeups.pending.mockResolvedValueOnce([wakeup({ id: "w9", reason: "scoping-complete", refId: "WT-12" })]);
    await runner.poll();
    await runner.idle();
    await runner.stop();
    expect(disk.check).not.toHaveBeenCalled();
    expect(fake.runs.update).toHaveBeenCalledWith("run1", { status: "done", error: null });
    expect(fake.drafts.published).toHaveBeenCalledExactlyOnceWith("WT-12", { runId: "run1", wakeupId: "w9" });
  });
});
