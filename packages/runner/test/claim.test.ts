import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { ApiRequestError, type BundleVersion, type Client, type Digest, type DigestItem, type HandoffConfig, isContractStop, DEFAULT_TEAM_SETTINGS, DRAIN_MS, type InProgressWatch, type LinearCheck, type RunnerDrain, type HandoffShape, RUN_IS_STOPPED, RUN_TURN_OF_OTHER_RUNNER, type Run, type TargetRepo, UnreadableBodyError, UnreadableRunError, type WatchWithRuns } from "@watchtower/contract";
import { CONTRACT_VERSION } from "@watchtower/contract/version";
import { CONTRACT_STOP, contractStop, createClaim, PROJECT_CONTRACT_STOP } from "../src/claim.ts";
import { brief } from "../src/errors.ts";
import type { RunnerIdentity } from "../src/identity.ts";
import { createBundles } from "../src/bundle.ts";
import { fillBlock } from "../src/handoff/blocks.ts";
import { createHandoffConfigs } from "../src/handoff/configs.ts";
import { createHandoffShape } from "../src/handoff-shape.ts";
import type { JevPort } from "../src/jev.ts";
import type { createOrder } from "../src/order.ts";
import { createSlots } from "../src/slots.ts";
import { bundleVersion, fakeClient, fakeContext, claimReport, deferred, fakeGitHub, HANDOFF_CONFIG, memoryBundleFs, run, settled, STACK_TARGETS, wakeup, watchWithRuns } from "./fakes.ts";
import { FIXTURE_BLOCKS, FIXTURE_SKILLS, FIXTURE_TABLE, fixtureHandoffFiles } from "../../contract/src/handoff-fixture.ts";

// A block of the handoff files of the test fixture, with the round cap and PR #9 in place.
const block = (name: string, rounds = 2) => fillBlock(FIXTURE_BLOCKS[name]!.replaceAll("{{roundCap}}", FIXTURE_BLOCKS["round-cap"]!), 9, rounds);

const T0 = Date.parse("2026-10-28T10:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

function unreadableRun(runId: string | null): UnreadableRunError {
  const parsed = z.object({ id: z.string() }).safeParse({ id: 1 });
  return new UnreadableRunError(runId, { id: runId, kind: "scoping" }, parsed.error!);
}

const SHAPE: HandoffShape = { proof: "output", proofReason: "jev", review: "light", reviewReason: "jev", model: "jev-latest@1.14.0", pOutput: 0.9, pLight: 0.85, outputThreshold: 0.8, lightThreshold: 0.8, skimMaxLines: 50, reviewPaths: [], codeLines: 40, testLines: 0, maxRounds: 2 };
// The shape of a watch with fullHandoff (ADR 0031 rule 1).
const USER_SHAPE: HandoffShape = { proof: "shots", proofReason: "user", review: "full", reviewReason: "user", model: null, pOutput: null, pLight: null, outputThreshold: null, lightThreshold: null, skimMaxLines: null, reviewPaths: null, codeLines: null, testLines: null, maxRounds: 2 };

type PickShape = ReturnType<typeof createHandoffShape>;

// The lease UUID of the runner of claimOf, and of another runner.
const RUNNER = "6f1c2a52-0d5e-4a43-9b8e-3c1d7f0a2b11";
const OTHER_RUNNER = "a2b0c9d4-5e6f-4a1b-8c2d-9e0f1a2b3c4d";

// The claim reads the open watches at most once in this time.
const PR_EVERY_MS = 60_000;

const drainOf = (over: Partial<RunnerDrain> = {}): RunnerDrain => ({
  opsRunId: null,
  runner: RUNNER,
  since: iso(T0 - 60_000),
  until: iso(T0 - 60_000 + DRAIN_MS),
  stopAt: null,
  ...over,
});

// The claims of a slot: the claims without chat, the chat claims out. A run of kind chat in claims stands for a run of
// a watch whose setup reads nothing: the fake gives each answer as it is.
const slotClaims = (client: { runs: { claim: { mock: { calls: unknown[][] } } } }) =>
  client.runs.claim.mock.calls.filter(([query]) => !(query as { chat?: true } | undefined)?.chat);

// claims: the answers of the claims without chat, in order. chatClaims: the answers of the claims with chat=true.
function claimOf({
  claims = [] as (Run | null | Error)[],
  chatClaims = [] as (Run | null | Error)[],
  maxRuns = 2,
  watch = watchWithRuns() as WatchWithRuns,
  pick = (async () => SHAPE) as PickShape,
  // The bundle version of each handoff claim, with its handoff config: the handoff files of the test fixture by default.
  handoffBundle = (async () => ({ version: bundleVersion(), config: HANDOFF_CONFIG })) as () => Promise<{ version: BundleVersion; config: HandoffConfig }>,
  drain = null as RunnerDrain | null,
  diskFull = false,
  heldBy = [] as string[],
  lease = { gone: false },
  identity = undefined as RunnerIdentity | undefined,
  github = fakeGitHub(),
  // max_open_prs, read at each claim. Undefined: the claim has no limit of the open PRs.
  maxOpenPrs = undefined as (() => number | null) | undefined,
  // The open watches of GET /in-progress.
  inProgress = (async () => []) as () => Promise<InProgressWatch[]>,
  maxHandoffRounds = 2,
  // The state of the target repo, read at each report. Undefined: the claim has none.
  targetRepo = undefined as (() => Promise<TargetRepo>) | undefined,
  // The last check of the Linear team, read at each report. Undefined: the claim has none.
  linearCheck = undefined as (() => LinearCheck | null) | undefined,
  // The items of the digest of the watch (WT-948). None by default.
  digest = [] as DigestItem[],
  ensureWorktree = (async () => "/repo/.worktrees/wt-12") as (input: { key: string; branch: string; runId?: string }) => Promise<string>,
  // The check of the queue, made on the signal of each claim. Undefined: each run is free.
  check = undefined as ((signal: AbortSignal) => (r: Run) => Promise<{ heldBy: string[]; heldByPaths: [] }>) | undefined,
  runnerStopped = (() => false) as () => boolean,
} = {}) {
  const client = {
    watches: { get: vi.fn(async () => watch), digest: vi.fn(async (_id: string, _query: { before: string }): Promise<Digest> => ({ items: digest })) },
    // The rounds of the PR, the newest first: a handoff run reads them for its range (ADR 0031). No round by default.
    reviews: { list: vi.fn(async () => [] as Array<{ coversSha: string | null }>) },
    health: vi.fn(async () => ({ contract: CONTRACT_VERSION })),
    runner: {
      report: vi.fn(async () => {}),
      get: vi.fn(async (): Promise<{ drain: RunnerDrain | null }> => ({ drain })),
    },
    wakeups: { pending: vi.fn(async () => []) },
    inProgress: { list: vi.fn(inProgress) },
    runs: {
      listReadable: vi.fn(async () => ({ runs: [] as Run[], unreadable: [] as unknown[] })),
      claim: vi.fn(async (query: { runner?: string; forced?: true; chat?: true; skipDev?: true } = {}) => {
        const next = (query.chat ? chatClaims : claims).shift() ?? null;
        if (next instanceof Error) throw next;
        return next;
      }),
      failUnreadable: vi.fn(async () => {}),
      update: vi.fn(async (_id: string, _patch: Record<string, unknown>) => {}),
    },
  };
  const slots = createSlots({ maxRuns, wake: () => {} });
  // The IDs of the claimed runs. The end of claim reports the turns, so a short work can end before claim returns.
  const claimedIds: string[] = [];
  const slotsClaim = slots.claim;
  slots.claim = (...args) => {
    claimedIds.push(args[1]);
    slotsClaim(...args);
  };
  const startRun = vi.fn(async () => "done" as const);
  const fetchOrigin = vi.fn(async (_cwd: string) => {});
  const handoffShape = vi.fn(pick);
  const lines: string[] = [];
  const clock = { now: T0 };
  const claim = createClaim(fakeContext({ client, github, runner: RUNNER, now: () => clock.now, log: (line) => lines.push(line), lifecycle: { leaseGone: () => lease.gone, stopped: runnerStopped } }), {
    order: { check: check ?? (() => async () => ({ heldBy: [], heldByPaths: [] })), of: async () => ({ base: null, heldBy, heldByPaths: [] }) } as unknown as ReturnType<typeof createOrder>,
    slots,
    identity,
    claimRetryMs: 60_000,
    diskHeld: async () => diskFull,
    updateCheckout: async () => {},
    fetchOrigin,
    ensureWorktree,
    targets: async () => STACK_TARGETS,
    ...(targetRepo && { targetRepo }),
    ...(linearCheck && { linearCheck }),
    watchPr: async () => ({ url: "https://github.com/buzdyk/watchtower/pull/9", base: "main", createdAt: iso(T0) }) as never,
    mergeBaseError: () => null,
    handoffShape,
    handoffBundle,
    maxHandoffRounds: () => maxHandoffRounds,
    beat: () => () => {},
    startRun,
    ...(maxOpenPrs && { prLimit: { max: maxOpenPrs, closed: () => false, everyMs: PR_EVERY_MS } }),
  });
  return { claim, client, slots, claimedIds, startRun, handoffShape, lines, clock, lease, github, fetchOrigin };
}

// The web app tells a contract stop from the other claim stops by the reason that the runner reports (WT-1001).
describe("isContractStop on the reasons of the runner", () => {
  const stopOf = (reason: string) => ({ reason: brief(reason) });

  it.each([
    ["CONTRACT_STOP", CONTRACT_STOP],
    ["PROJECT_CONTRACT_STOP", PROJECT_CONTRACT_STOP],
    ["the contract stop of WT", contractStop("WT")],
    ["the contract stop of NS", contractStop("NS")],
  ])("is true for %s", (_, reason) => {
    expect(isContractStop(stopOf(reason))).toBe(true);
  });

  it("is false for the stop of a claim response body that cannot be read", () => {
    expect(isContractStop(stopOf("The claim response body cannot be read as JSON: Unexpected end of JSON input"))).toBe(false);
  });
});

describe("createClaim", () => {
  // The limit of the open PRs of the team (max_open_prs).
  describe("the limit of the open PRs", () => {
    // An open watch of the team with an open PR.
    const openPr = (n: number) =>
      ({ id: `w${n}`, issue: `WT-${n}`, team: "WT", doneAt: null, prUrl: `https://github.com/buzdyk/watchtower/pull/${n}`, prMergedAt: null, latestRun: null, branch: null }) as unknown as InProgressWatch;
    const opens = (n: number) => Array.from({ length: n }, (_, i) => openPr(i + 1));

    it("claims with skipDev at the limit, logs why, and reports the count and the limit", async () => {
      const { claim, client, lines } = claimOf({ maxOpenPrs: () => 2, inProgress: async () => opens(2) });
      await claim.claim();
      expect(slotClaims(client)[0]).toEqual([{ runner: RUNNER, skipDev: true }]);
      expect(lines).toContain("claim: 2 open PRs, the limit is 2, so the runner claims no dev run that is not forced.");
      expect(client.runner.report).toHaveBeenCalledWith(expect.objectContaining({ openPrs: { count: 2, limit: 2 } }));
    });

    it("claims with no skipDev under the limit, and with no limit", async () => {
      for (const [limit, open] of [[2, { count: 1, limit: 2 }], [null, null]] as const) {
        const { claim, client } = claimOf({ maxOpenPrs: () => limit, inProgress: async () => opens(1) });
        await claim.claim();
        expect(slotClaims(client)[0]).toEqual([{ runner: RUNNER }]);
        expect(client.runner.report).toHaveBeenCalledWith(expect.objectContaining({ openPrs: open }));
      }
    });

    // A forced run does not wait for the limit: the claim of the forced slot has no skipDev.
    it("claims a forced run in the forced slot with no skipDev at the limit", async () => {
      const forced = run({ kind: "dev", forcedAt: iso(T0) });
      const { claim, client, slots } = claimOf({ claims: [forced], maxRuns: 1, maxOpenPrs: () => 2, inProgress: async () => opens(3) });
      let end = () => {};
      slots.claim("WT-100", "busy", () => new Promise<void>((resolve) => (end = resolve)), () => {});
      await claim.claim();
      expect(slotClaims(client)).toEqual([[{ runner: RUNNER, forced: true }]]);
      expect(slots.claimed(forced.id)).toBe(true);
      end();
    });

    // A merge or a close frees the slot at the next read of the open watches.
    it("claims dev runs again at the next claim under the limit, and logs it once", async () => {
      let watches = opens(2);
      const { claim, client, lines, clock } = claimOf({ maxOpenPrs: () => 2, inProgress: async () => watches });
      await claim.claim();
      await claim.claim();
      watches = opens(1);
      clock.now += PR_EVERY_MS;
      await claim.claim();
      await claim.claim();
      const calls = slotClaims(client).map(([q]) => q);
      expect(calls).toEqual([
        { runner: RUNNER, skipDev: true },
        { runner: RUNNER, skipDev: true },
        { runner: RUNNER },
        { runner: RUNNER },
      ]);
      expect(lines.filter((l) => l.includes("open PRs"))).toEqual([
        "claim: 2 open PRs, the limit is 2, so the runner claims no dev run that is not forced.",
        "claim: the open PRs are under the limit, so the runner claims dev runs again.",
      ]);
    });

    it("keeps the last count when the read fails, and logs the failure once", async () => {
      let fail = false;
      const { claim, client, lines, clock } = claimOf({
        maxOpenPrs: () => 4,
        inProgress: async () => {
          if (fail) throw new Error("api down");
          return opens(4);
        },
      });
      await claim.claim();
      fail = true;
      clock.now += PR_EVERY_MS;
      await claim.claim();
      // A read that fails counts against PR_EVERY_MS: the next claim does not read.
      await claim.claim();
      expect(client.inProgress.list).toHaveBeenCalledTimes(2);
      expect(slotClaims(client).map(([q]) => q)).toEqual([
        { runner: RUNNER, skipDev: true },
        { runner: RUNNER, skipDev: true },
        { runner: RUNNER, skipDev: true },
      ]);
      expect(lines.filter((l) => l.includes("cannot read the open PRs"))).toEqual([
        "claim: the runner cannot read the open PRs, so it keeps the last count: Error: api down",
      ]);
    });

    // The poll resumes an interrupted dev run. It counts while it is interrupted, so that a later resume does not go
    // past the limit.
    it("claims with skipDev at the limit when a watch with no PR has an interrupted dev run", async () => {
      const interrupted = { ...openPr(5), prUrl: null, latestRun: run({ kind: "dev", status: "interrupted" }) } as InProgressWatch;
      const { claim, client } = claimOf({ maxOpenPrs: () => 1, inProgress: async () => [interrupted] });
      await claim.claim();
      expect(slotClaims(client)[0]).toEqual([{ runner: RUNNER, skipDev: true }]);
      expect(client.runner.report).toHaveBeenCalledWith(expect.objectContaining({ openPrs: { count: 1, limit: 1 } }));
    });

    // The limit comes from the settings of the runner. With no count, the claim fails closed.
    it("claims with skipDev when the first read fails, reports no count, and logs it once", async () => {
      const { claim, client, lines, clock } = claimOf({
        maxOpenPrs: () => 2,
        inProgress: async () => {
          throw new Error("api down");
        },
      });
      await claim.claim();
      clock.now += PR_EVERY_MS;
      await claim.claim();
      expect(slotClaims(client).map(([q]) => q)).toEqual([
        { runner: RUNNER, skipDev: true },
        { runner: RUNNER, skipDev: true },
      ]);
      expect(client.inProgress.list).toHaveBeenCalledTimes(2);
      expect(client.runner.report).toHaveBeenCalledWith(expect.objectContaining({ openPrs: null }));
      expect(lines.filter((l) => l.includes("cannot read the open PRs"))).toEqual([
        "claim: the runner cannot read the open PRs and has no count, so it claims no dev run that is not forced: Error: api down",
      ]);
    });

    // A dev run that runs has no PR yet, and opens one at its end: each dev run that the claim gives counts at once, so
    // the next claim of the same tick skips the dev runs at the limit.
    it("counts each dev run that it claims, so the next claim of the tick sends skipDev at the limit", async () => {
      const queue = [run({ kind: "dev", id: "d1", issue: "WT-1", watchId: "w1" }), run({ kind: "dev", id: "d2", issue: "WT-2", watchId: "w2" }), run({ kind: "dev", id: "d3", issue: "WT-3", watchId: "w3" })];
      const { claim, client, slots, lines, startRun } = claimOf({ maxRuns: 3, maxOpenPrs: () => 1, inProgress: async () => [] });
      client.runs.claim.mockImplementation(async (query) => (query?.skipDev || query?.chat ? null : (queue.shift() ?? null)));
      // The turn of each claimed run lasts to the end of the test.
      startRun.mockImplementation(() => new Promise<"done">(() => {}));
      await claim.claim();
      expect(slotClaims(client).map(([q]) => q)).toEqual([{ runner: RUNNER }, { runner: RUNNER, skipDev: true }]);
      expect(slots.claimed("d1")).toBe(true);
      expect(slots.claimed("d2")).toBe(false);
      expect(lines).toContain("claim: 1 open PR, the limit is 1, so the runner claims no dev run that is not forced.");
    });

    // GET /in-progress is heavy: the claim reads it at most once each PR_EVERY_MS.
    it("reads the open watches once in the claims of one PR_EVERY_MS, and again after it", async () => {
      const { claim, client, clock } = claimOf({ maxOpenPrs: () => 2, inProgress: async () => opens(2) });
      for (let i = 0; i < 6; i++) {
        await claim.claim();
        clock.now += 5_000;
      }
      expect(client.inProgress.list).toHaveBeenCalledTimes(1);
      expect(slotClaims(client).every(([q]) => (q as { skipDev?: true } | undefined)?.skipDev)).toBe(true);
      clock.now = T0 + PR_EVERY_MS;
      await claim.claim();
      expect(client.inProgress.list).toHaveBeenCalledTimes(2);
    });

    // GET /in-progress is heavy: a failing api gets at most one read each PR_EVERY_MS, and the claim keeps its skipDev.
    it("reads the open watches once in the claims of one PR_EVERY_MS while the reads fail", async () => {
      const { claim, client, clock } = claimOf({
        maxOpenPrs: () => 2,
        inProgress: async () => {
          throw new Error("api down");
        },
      });
      for (let i = 0; i < 6; i++) {
        await claim.claim();
        clock.now += 5_000;
      }
      expect(client.inProgress.list).toHaveBeenCalledTimes(1);
      expect(slotClaims(client)).toHaveLength(6);
      expect(slotClaims(client).every(([q]) => (q as { skipDev?: true } | undefined)?.skipDev)).toBe(true);
      clock.now = T0 + PR_EVERY_MS;
      await claim.claim();
      expect(client.inProgress.list).toHaveBeenCalledTimes(2);
    });

    // The poll resumes a dev run inside the time of the last read: the run counts at once, and its end starts a read.
    it("counts a resumed dev run at once, and reads the open watches at the next claim after the end of the resume", async () => {
      const { claim, client, clock } = claimOf({ maxOpenPrs: () => 1, inProgress: async () => [] });
      await claim.claim();
      expect(slotClaims(client).at(-1)).toEqual([{ runner: RUNNER }]);
      claim.devRunResumed(run({ kind: "dev", id: "d9", issue: "WT-9", watchId: "w9" }));
      clock.now += 5_000;
      await claim.claim();
      expect(slotClaims(client).at(-1)).toEqual([{ runner: RUNNER, skipDev: true }]);
      expect(client.inProgress.list).toHaveBeenCalledTimes(1);
      claim.devRunEnded("d9");
      await claim.claim();
      expect(client.inProgress.list).toHaveBeenCalledTimes(2);
      expect(slotClaims(client).at(-1)).toEqual([{ runner: RUNNER }]);
    });

    // A dev run ends while a read is in flight: that read can be older than the PR of the run. The read does not keep
    // the cache, and the run counts until a read that starts after its end.
    it("reads again at the next claim and counts the run when a dev run ends during a read", async () => {
      const gate = deferred();
      let watches: InProgressWatch[] = [];
      let reads = 0;
      const { claim, client, clock } = claimOf({
        maxOpenPrs: () => 1,
        inProgress: async () => {
          reads += 1;
          const snapshot = watches;
          if (reads === 2) await gate.promise;
          return snapshot;
        },
      });
      await claim.claim();
      clock.now += PR_EVERY_MS;
      const second = claim.claim();
      await vi.waitFor(() => expect(client.inProgress.list).toHaveBeenCalledTimes(2));
      // d7 opens the PR of w7 and ends while the read of the second claim is in flight, with the list from before.
      claim.devRunResumed(run({ kind: "dev", id: "d7", issue: "WT-7", watchId: "w7" }));
      watches = [openPr(7)];
      claim.devRunEnded("d7");
      gate.resolve();
      await second;
      expect(slotClaims(client).at(-1)).toEqual([{ runner: RUNNER, skipDev: true }]);
      await claim.claim();
      expect(client.inProgress.list).toHaveBeenCalledTimes(3);
      expect(slotClaims(client).at(-1)).toEqual([{ runner: RUNNER, skipDev: true }]);
    });

    // A dev run opens its PR and ends. The last read is older than the PR: the count keeps the dev run until a read
    // that starts after its end, and the next claim reads.
    describe("a dev run of the runner that ends", () => {
      async function endedDevRun({ fail }: { fail: boolean }) {
        let watches: InProgressWatch[] = [];
        let failing = false;
        const queue = [run({ kind: "dev", id: "d1", issue: "WT-1", watchId: "w1" }), run({ kind: "dev", id: "d2", issue: "WT-2", watchId: "w2" })];
        const s = claimOf({
          maxRuns: 3,
          maxOpenPrs: () => 1,
          inProgress: async () => {
            if (failing) throw new Error("api down");
            return watches;
          },
        });
        s.client.runs.claim.mockImplementation(async (query) => (query?.skipDev || query?.chat ? null : (queue.shift() ?? null)));
        let end = () => {};
        s.startRun.mockImplementation(() => new Promise<"done">((resolve) => (end = () => resolve("done"))));
        await s.claim.claim();
        expect(s.slots.claimed("d1")).toBe(true);
        watches = [openPr(1)];
        failing = fail;
        await vi.waitFor(() => expect(s.startRun).toHaveBeenCalled());
        end();
        await s.slots.claimTask("d1");
        expect(s.slots.claimed("d1")).toBe(false);
        await s.claim.claim();
        return s;
      }

      it("reads the open watches at the next claim, and counts the PR of the run", async () => {
        const { client, slots } = await endedDevRun({ fail: false });
        expect(client.inProgress.list).toHaveBeenCalledTimes(2);
        expect(slotClaims(client).at(-1)).toEqual([{ runner: RUNNER, skipDev: true }]);
        expect(slots.claimed("d2")).toBe(false);
      });

      it("counts the run when the read after its end fails", async () => {
        const { client, slots } = await endedDevRun({ fail: true });
        expect(slotClaims(client).at(-1)).toEqual([{ runner: RUNNER, skipDev: true }]);
        expect(slots.claimed("d2")).toBe(false);
      });
    });
  });

  it("claims a run and starts its turn through startRun", async () => {
    const claimed = run({ kind: "chat", issue: null });
    const { claim, claimedIds, client, slots, startRun } = claimOf({ chatClaims: [claimed] });
    await claim.claim();
    expect(client.runs.claim.mock.calls).toEqual([[{ runner: RUNNER, chat: true }], [{ runner: RUNNER, chat: true }], [{ runner: RUNNER }]]);
    expect(claimedIds).toContain(claimed.id);
    await Promise.all(slots.claimTasks());
    expect(startRun).toHaveBeenCalledWith(claimed, expect.objectContaining({ kind: "chat", cwd: "/repo" }), expect.any(Function));
    await settled();
    expect(slots.claimed(claimed.id)).toBe(false);
  });

  // The wakeup keeps its wait for a slot of maxRuns: only a forced run claims, in the forced slot (WT-817).
  it("claims only a forced run while a wakeup waits for a slot", async () => {
    const forced = run({ kind: "chat", issue: null, forcedAt: iso(T0) });
    const { claim, client, slots, startRun } = claimOf({ claims: [forced], maxRuns: 2 });
    let endForced = () => {};
    startRun.mockImplementationOnce(() => new Promise((resolve) => (endForced = () => resolve("done"))));
    let endBusy = () => {};
    slots.claim("WT-100", "busy-0", () => new Promise<void>((resolve) => (endBusy = resolve)), () => {});
    slots.wait();
    await claim.claim();
    expect(slotClaims(client)).toEqual([[{ runner: RUNNER, forced: true }]]);
    expect(slots.claimed(forced.id)).toBe(true);
    expect(slots.counts()).toEqual({ maxRuns: 2, active: 2, forced: 1, chats: 0 });
    // The slot of maxRuns stays free for the wakeup.
    expect(slots.free()).toBe(true);
    expect(slots.waiting()).toBe(true);
    endForced();
    endBusy();
    await Promise.all(slots.claimTasks());
    await settled();
  });

  describe("the forced slot (WT-817)", () => {
    // Each slot of maxRuns is taken by a run of another issue.
    const fill = (slots: ReturnType<typeof createSlots>, n: number) => {
      const ends: (() => void)[] = [];
      for (let i = 0; i < n; i++) {
        slots.claim(`WT-${100 + i}`, `busy-${i}`, () => new Promise<void>((resolve) => ends.push(resolve)), () => {});
      }
      return ends;
    };

    it("claims a forced run in the forced slot when each slot of maxRuns is taken", async () => {
      const forced = run({ kind: "chat", issue: null, forcedAt: iso(T0) });
      const { claim, client, slots, startRun, lines } = claimOf({ claims: [forced], maxRuns: 2 });
      let endForced = () => {};
      startRun.mockImplementationOnce(() => new Promise((resolve) => (endForced = () => resolve("done"))));
      const ends = fill(slots, 2);
      expect(slots.free()).toBe(false);
      await claim.claim();
      expect(slotClaims(client)).toEqual([[{ runner: RUNNER, forced: true }]]);
      expect(slots.claimed(forced.id)).toBe(true);
      expect(slots.counts()).toEqual({ maxRuns: 2, active: 3, forced: 1, chats: 0 });
      expect(lines).toContain(`run ${forced.id}: the run is forced, and takes the forced slot: max_runs is 2.`);
      endForced();
      await Promise.all([slots.claimTask(forced.id)]);
      expect(startRun).toHaveBeenCalledWith(forced, expect.anything(), expect.any(Function));
      expect(slots.counts()).toEqual({ maxRuns: 2, active: 2, forced: 0, chats: 0 });
      for (const end of ends) end();
      await settled();
    });

    it("claims no second forced run while the forced slot is busy: it waits in the queue", async () => {
      const first = run({ kind: "chat", issue: null, forcedAt: iso(T0) });
      const { claim, client, slots, startRun } = claimOf({ claims: [first], maxRuns: 1 });
      let endFirst = () => {};
      startRun.mockImplementationOnce(() => new Promise((resolve) => (endFirst = () => resolve("done"))));
      const ends = fill(slots, 1);
      await claim.claim();
      expect(slots.forcedFree()).toBe(false);
      client.runs.claim.mockClear();
      await claim.claim();
      expect(slotClaims(client)).toEqual([]);
      endFirst();
      for (const end of ends) end();
      await Promise.all(slots.claimTasks());
      await settled();
    });

    it("claims as usual, forced runs first by the api, while a slot of maxRuns is free", async () => {
      const forced = run({ kind: "chat", issue: null, forcedAt: iso(T0) });
      const { claim, client, slots, startRun } = claimOf({ claims: [forced, null], maxRuns: 2 });
      let endForced = () => {};
      startRun.mockImplementationOnce(() => new Promise((resolve) => (endForced = () => resolve("done"))));
      await claim.claim();
      expect(slotClaims(client)[0]).toEqual([{ runner: RUNNER }]);
      expect(slots.counts()).toMatchObject({ active: 1, forced: 0 });
      endForced();
      await Promise.all(slots.claimTasks());
      await settled();
    });

    it("claims no forced run during a usage-limit pause, a drain or a disk hold", async () => {
      const { claim, client, slots } = claimOf({ claims: [run({ forcedAt: iso(T0) })], maxRuns: 1, drain: drainOf() });
      const ends = fill(slots, 1);
      await claim.claim();
      expect(client.runs.claim).not.toHaveBeenCalled();
      const paused = claimOf({ claims: [run({ forcedAt: iso(T0) })], maxRuns: 1 });
      const pausedEnds = fill(paused.slots, 1);
      paused.claim.readPause([wakeup({ reason: "usage-limit", createdAt: iso(T0 - 60_000), dueAt: iso(T0 + 60 * 60_000) })]);
      await paused.claim.claim();
      expect(paused.client.runs.claim).not.toHaveBeenCalled();
      const disk = claimOf({ claims: [run({ forcedAt: iso(T0) })], maxRuns: 1, diskFull: true });
      const diskEnds = fill(disk.slots, 1);
      await disk.claim.claim();
      expect(disk.client.runs.claim).not.toHaveBeenCalled();
      for (const end of [...ends, ...pausedEnds, ...diskEnds]) end();
      await settled();
    });

    it("reports the state of the target repo, reads it at each report, and reports again when it changes", async () => {
      const stack: TargetRepo = { mode: "stack", missing: [], error: null, worktreeFailure: null, unmatchedPaths: null };
      let state = stack;
      const targetRepo = vi.fn(async () => state);
      const { claim, client } = claimOf({ targetRepo });
      await claim.claim();
      expect(client.runner.report).toHaveBeenCalledTimes(1);
      expect(client.runner.report).toHaveBeenLastCalledWith(expect.objectContaining({ targetRepo: stack }));
      expect(targetRepo).toHaveBeenCalledTimes(2);
      // The same state: no report.
      await claim.claim();
      expect(client.runner.report).toHaveBeenCalledTimes(1);
      const failure = { at: iso(T0), runId: "r1", name: "wt-12", branch: "b", path: "/repo/.worktrees/wt-12", error: "no" };
      for (const next of [
        { ...stack, mode: "no-stack" },
        { ...stack, mode: "partial", missing: ["down"] },
        { ...stack, mode: "unreadable", error: "The Makefile of /repo does not read: EISDIR" },
        { ...stack, worktreeFailure: failure },
        // A new check of the hold and full review paths, e.g. after a new settings version (WT-1071).
        { ...stack, unmatchedPaths: { settingsVersionId: "v2", mergeHoldPaths: ["gone/**"], fullReviewPaths: [] } },
        stack,
      ] as TargetRepo[]) {
        state = next;
        const reports = client.runner.report.mock.calls.length;
        await claim.claim();
        expect(client.runner.report).toHaveBeenCalledTimes(reports + 1);
        expect(client.runner.report).toHaveBeenLastCalledWith(expect.objectContaining({ targetRepo: next }));
      }
    });

    it("reports the check of the Linear team, and reports again when its key or its problem changes (WT-1073)", async () => {
      let check: LinearCheck | null = null;
      const { claim, client } = claimOf({ linearCheck: () => check });
      await claim.claim();
      expect(client.runner.report).toHaveBeenLastCalledWith(expect.objectContaining({ linear: null }));
      for (const problem of [null, "team", "token", null] as const) {
        check = { key: "WT", problem, checkedAt: iso(T0) };
        const reports = client.runner.report.mock.calls.length;
        await claim.claim();
        expect(client.runner.report).toHaveBeenCalledTimes(reports + 1);
        expect(client.runner.report).toHaveBeenLastCalledWith(expect.objectContaining({ linear: check }));
      }
      // A new answer of the same check: no report.
      check = { key: "WT", problem: null, checkedAt: iso(T0 + 60_000) };
      const reports = client.runner.report.mock.calls.length;
      await claim.claim();
      expect(client.runner.report).toHaveBeenCalledTimes(reports);
      // Another key with the same problem: one more report.
      check = { key: "NS", problem: null, checkedAt: iso(T0 + 60_000) };
      await claim.claim();
      expect(client.runner.report).toHaveBeenCalledTimes(reports + 1);
      expect(client.runner.report).toHaveBeenLastCalledWith(expect.objectContaining({ linear: check }));
    });

    it("reports targetRepo null with no state of the target repo, and when the read of it fails", async () => {
      const { claim, client } = claimOf();
      await claim.claim();
      expect(client.runner.report).toHaveBeenLastCalledWith(expect.objectContaining({ targetRepo: null }));
      const failed = claimOf({ targetRepo: async () => Promise.reject(new Error("boom")) });
      await failed.claim.claim();
      expect(failed.client.runner.report).toHaveBeenLastCalledWith(expect.objectContaining({ targetRepo: null }));
      expect(failed.lines).toContain("claim: the runner cannot read the state of the target repo: boom");
    });

    // The worktree failure of targetRepo names the run of the make worktree.
    it("gives the ID of the run to make worktree", async () => {
      const dev = run({ kind: "dev", forcedAt: iso(T0) });
      const ensureWorktree = vi.fn(async (_input: { key: string; branch: string; runId?: string }) => "/repo/.worktrees/wt-12");
      const { claim } = claimOf({ claims: [dev], ensureWorktree });
      await claim.claim();
      await vi.waitFor(() => expect(ensureWorktree).toHaveBeenCalledWith(expect.objectContaining({ runId: dev.id })));
      await settled();
    });

    it("reports the turns of the slots when they change", async () => {
      const forced = run({ kind: "chat", issue: null, forcedAt: iso(T0) });
      const { claim, client, slots, startRun } = claimOf({ claims: [forced], maxRuns: 1 });
      let endForced = () => {};
      startRun.mockImplementationOnce(() => new Promise((resolve) => (endForced = () => resolve("done"))));
      const ends = fill(slots, 1);
      await claim.claim();
      // The claim reports the turns at its start and at its end.
      expect((client.runner.report.mock.calls as unknown as [{ slots: unknown }][]).map(([report]) => report.slots)).toEqual([
        { maxRuns: 1, active: 1, forced: 0, chats: 0 },
        { maxRuns: 1, active: 2, forced: 1, chats: 0 },
      ]);
      // The turns did not change: no report.
      await claim.claim();
      expect(client.runner.report).toHaveBeenCalledTimes(2);
      endForced();
      await slots.claimTask(forced.id);
      await settled();
      await claim.claim();
      expect(client.runner.report).toHaveBeenLastCalledWith(expect.objectContaining({ slots: { maxRuns: 1, active: 1, forced: 0, chats: 0 } }));
      for (const end of ends) end();
      await Promise.all(slots.claimTasks());
      await settled();
    });

    // The api does not check the lease: a report after the loss of the lease writes over the report of the holder.
    it("sends no report at the end of a claim after the loss of the lease", async () => {
      const claimed = run({ kind: "chat", issue: null });
      const { claim, client, slots, claimedIds, lease } = claimOf({ claims: [claimed] });
      client.runs.claim.mockImplementationOnce(async () => {
        lease.gone = true;
        return claimed;
      });
      await claim.claim();
      expect(claimedIds).toEqual([claimed.id]);
      // Only the report of the start of the claim, before the loss of the lease.
      expect(client.runner.report).toHaveBeenCalledTimes(1);
      expect(client.runner.report).toHaveBeenCalledWith(expect.objectContaining({ slots: { maxRuns: 2, active: 0, forced: 0, chats: 0 } }));
      await Promise.all(slots.claimTasks());
      await settled();
    });

    it("reports the turns of a forced claim at the end of the claim", async () => {
      const forced = run({ kind: "chat", issue: null, forcedAt: iso(T0) });
      const { claim, client, slots, startRun } = claimOf({ claims: [forced], maxRuns: 1 });
      let endForced = () => {};
      startRun.mockImplementationOnce(() => new Promise((resolve) => (endForced = () => resolve("done"))));
      const ends = fill(slots, 1);
      await claim.claim();
      expect(client.runner.report).toHaveBeenLastCalledWith(expect.objectContaining({ slots: { maxRuns: 1, active: 2, forced: 1, chats: 0 } }));
      endForced();
      for (const end of ends) end();
      await Promise.all(slots.claimTasks());
      await settled();
    });

    it("a forced run that the claim finds blocked goes back to the queue and frees the forced slot", async () => {
      const forced = run({ kind: "dev", issue: "WT-12", forcedAt: iso(T0) });
      const { claim, client, slots, startRun, lines } = claimOf({ claims: [forced], maxRuns: 1, heldBy: ["WT-11"] });
      const ends = fill(slots, 1);
      await claim.claim();
      expect(slots.claimed(forced.id)).toBe(true);
      expect(slots.forcedFree()).toBe(false);
      await slots.claimTask(forced.id);
      await settled();
      expect(client.runs.update).toHaveBeenCalledWith(forced.id, { status: "queued", heldBy: ["WT-11"], heldByPaths: [] });
      expect(lines.some((l) => l.includes("waits for WT-11"))).toBe(true);
      expect(startRun).not.toHaveBeenCalled();
      expect(slots.forcedFree()).toBe(true);
      expect(slots.counts()).toEqual({ maxRuns: 1, active: 1, forced: 0, chats: 0 });
      for (const end of ends) end();
      await settled();
    });
  });

  // A chat run takes no slot of maxRuns: a person waits for its reply (WT-929).
  describe("the chat runs (WT-929)", () => {
    const fill = (slots: ReturnType<typeof createSlots>, n: number) => {
      const ends: (() => void)[] = [];
      for (let i = 0; i < n; i++) {
        slots.claim(`WT-${100 + i}`, `busy-${i}`, () => new Promise<void>((resolve) => ends.push(resolve)), () => {});
      }
      return ends;
    };

    it("claims each queued chat run in the same tick while the watch turns take each slot of maxRuns and the forced slot", async () => {
      const first = run({ id: "chat-run-1", kind: "chat", chatId: "chat-1" });
      const second = run({ id: "chat-run-2", kind: "chat", chatId: "chat-2" });
      const { claim, client, slots, startRun } = claimOf({ chatClaims: [first, second], maxRuns: 2 });
      const turnEnds: (() => void)[] = [];
      startRun.mockImplementation(() => new Promise((resolve) => turnEnds.push(() => resolve("done"))));
      const ends = fill(slots, 2);
      slots.claim("WT-200", "forced-0", () => new Promise<void>((resolve) => ends.push(resolve)), () => {}, "forced");
      slots.wait();
      await claim.claim();
      expect(client.runs.claim.mock.calls).toEqual([
        [{ runner: RUNNER, chat: true }],
        [{ runner: RUNNER, chat: true }],
        [{ runner: RUNNER, chat: true }],
      ]);
      expect(slots.claimed(first.id)).toBe(true);
      expect(slots.claimed(second.id)).toBe(true);
      expect(slots.counts()).toEqual({ maxRuns: 2, active: 3, forced: 1, chats: 2 });
      expect(client.runner.report).toHaveBeenLastCalledWith(expect.objectContaining({ slots: { maxRuns: 2, active: 3, forced: 1, chats: 2 } }));
      await settled();
      for (const end of turnEnds) end();
      await Promise.all([slots.claimTask(first.id), slots.claimTask(second.id)]);
      expect(slots.counts()).toEqual({ maxRuns: 2, active: 3, forced: 1, chats: 0 });
      expect(slots.free()).toBe(false);
      for (const end of ends) end();
      await settled();
    });

    it("claims the chat runs before the runs of the slots", async () => {
      const chat = run({ kind: "chat" });
      const { claim, client, slots } = claimOf({ chatClaims: [chat], maxRuns: 1 });
      await claim.claim();
      expect(client.runs.claim.mock.calls).toEqual([[{ runner: RUNNER, chat: true }], [{ runner: RUNNER, chat: true }], [{ runner: RUNNER }]]);
      await Promise.all(slots.claimTasks());
      await settled();
    });

    // An api from before the chat claim does not read the chat key, and gives any queued run.
    it("puts a run that is not a chat run from the chat claim in a slot of maxRuns, and claims no more chat runs in the tick", async () => {
      const first = run({ id: "scoping-1", kind: "scoping", issue: "WT-301" });
      const second = run({ id: "scoping-2", kind: "scoping", issue: "WT-302" });
      const { claim, client, slots, startRun, lines } = claimOf({ chatClaims: [first, second], maxRuns: 1 });
      startRun.mockImplementation(() => new Promise(() => {}));
      await claim.claim();
      const chatClaims = client.runs.claim.mock.calls.filter(([query]) => (query as { chat?: true } | undefined)?.chat);
      expect(chatClaims).toHaveLength(1);
      expect(slots.claimed(first.id)).toBe(true);
      expect(slots.claimed(second.id)).toBe(false);
      expect(slots.counts()).toEqual({ maxRuns: 1, active: 1, forced: 0, chats: 0 });
      expect(lines).toContain("run scoping-1: the chat claim gave a run of kind scoping. The run takes a slot of max_runs.");
    });

    it("claims no chat run during a usage-limit pause, a drain or a disk hold", async () => {
      const chatRun = () => run({ kind: "chat" });
      const drained = claimOf({ chatClaims: [chatRun()], drain: drainOf() });
      await drained.claim.claim();
      expect(drained.client.runs.claim).not.toHaveBeenCalled();
      const paused = claimOf({ chatClaims: [chatRun()] });
      paused.claim.readPause([wakeup({ reason: "usage-limit", createdAt: iso(T0 - 60_000), dueAt: iso(T0 + 60 * 60_000) })]);
      await paused.claim.claim();
      expect(paused.client.runs.claim).not.toHaveBeenCalled();
      const disk = claimOf({ chatClaims: [chatRun()], diskFull: true });
      await disk.claim.claim();
      expect(disk.client.runs.claim).not.toHaveBeenCalled();
    });

    it("keeps the stop of a claim of a slot and its series when the chat claim gives no run", async () => {
      const { claim, client, clock, lines } = claimOf({ claims: [unreadableRun(null), unreadableRun(null)] });
      await claim.claim();
      clock.now = T0 + 60_000;
      await claim.claim();
      expect(lines).not.toContain("claim: the claim gave a readable run or no run. The runner claims runs again.");
      // The second stop in a row doubles the wait.
      expect(client.runner.report).toHaveBeenLastCalledWith(
        expect.objectContaining({ claimStop: expect.objectContaining({ since: iso(T0), retryAt: iso(T0 + 3 * 60_000) }) }),
      );
    });

    it("clears the stop of the chat claim when the chat claim gives no run", async () => {
      const { claim, clock, lines } = claimOf({ chatClaims: [new UnreadableBodyError(200, new Error("bad json"))] });
      await claim.claim();
      clock.now = T0 + 60_000;
      await claim.claim();
      expect(lines).toContain("claim: the claim gave a readable run or no run. The runner claims runs again.");
    });

    it("stops the claims of the tick when the chat claim cannot read the body", async () => {
      const { claim, client } = claimOf({ chatClaims: [new UnreadableBodyError(200, new Error("bad json"))], claims: [run()] });
      await claim.claim();
      expect(client.runs.claim.mock.calls).toEqual([[{ runner: RUNNER, chat: true }]]);
    });
  });

  // The api rejects the report of a runner that does not hold the lease (WT-893).
  describe("the runner of the lease in the report (WT-893)", () => {
    it("sends the runner of its lease in each report", async () => {
      const { claim, client } = claimOf();
      await claim.claim();
      expect(client.runner.report).toHaveBeenCalledWith(expect.objectContaining({ runner: RUNNER }));
      expect((client.runner.report.mock.calls as unknown[][]).every(([input]) => (input as { runner?: string }).runner === RUNNER)).toBe(true);
    });

    it("logs one line on a 409 of the report, does not throw, and claims on", async () => {
      const { claim, client, lines } = claimOf();
      const holder = { runner: OTHER_RUNNER, pid: 7, expiresAt: iso(T0 + 60_000) };
      client.runner.report.mockRejectedValueOnce(new ApiRequestError(409, null, holder));
      await expect(claim.claim()).resolves.toBeUndefined();
      const failed = lines.filter((l) => l.startsWith("claim: the runner cannot report the state of its claim."));
      expect(failed).toHaveLength(1);
      expect(failed[0]).toContain(
        `The runner with pid ${holder.pid} holds the lease until ${holder.expiresAt}, and the api did not store the report. The next claim tries again.`,
      );
      expect(client.runs.claim).toHaveBeenCalled();
    });
  });

  // Each site that reports the claim sends no report after the loss of the lease. The state of the claim still changes.
  describe("no report after the loss of the lease (WT-837)", () => {
    const stopOf = (reason: string) => expect.objectContaining({ claimStop: expect.objectContaining({ reason }) });

    it("sends no report at the start of a claim when the lease is lost before it", async () => {
      const { claim, client, lease } = claimOf({ claims: [run()] });
      client.wakeups.pending.mockImplementationOnce(async () => {
        lease.gone = true;
        return [];
      });
      await claim.claim();
      expect(client.runner.report).not.toHaveBeenCalled();
      expect(client.runs.claim).not.toHaveBeenCalled();
    });

    it("sends no report when the lease goes while the state of the target repo is read", async () => {
      const lease = { gone: false };
      const targetRepo = vi.fn(async (): Promise<TargetRepo> => {
        lease.gone = true;
        return { mode: "stack", missing: [], error: null, worktreeFailure: null, unmatchedPaths: null };
      });
      const { claim, client } = claimOf({ targetRepo, lease });
      await claim.claim();
      expect(targetRepo).toHaveBeenCalled();
      expect(client.runner.report).not.toHaveBeenCalled();
    });

    it("sends no report at the clear of the contract stop", async () => {
      const { claim, client, clock, lease, lines } = claimOf();
      client.health.mockResolvedValueOnce({ contract: "other" });
      await claim.claim();
      expect(client.runner.report).toHaveBeenLastCalledWith(stopOf(CONTRACT_STOP));
      const reports = client.runner.report.mock.calls.length;
      clock.now = T0 + 60_000;
      client.health.mockImplementationOnce(async () => {
        lease.gone = true;
        return { contract: CONTRACT_VERSION };
      });
      await claim.claim();
      expect(client.runner.report).toHaveBeenCalledTimes(reports);
      expect(lines).toContain("claim: the contract of the api is the contract of this runner. The runner claims runs again.");
    });

    it("sends no report when a claim stop clears after runs.claim", async () => {
      const { claim, client, clock, lease, lines } = claimOf();
      client.runs.claim.mockRejectedValueOnce(new UnreadableBodyError(200, new SyntaxError("x")));
      await claim.claim();
      expect(client.runner.report).toHaveBeenLastCalledWith(stopOf("The claim response body cannot be read as JSON: x"));
      const reports = client.runner.report.mock.calls.length;
      clock.now = T0 + 60_000;
      client.runs.claim.mockImplementationOnce(async () => {
        lease.gone = true;
        return null;
      });
      await claim.claim();
      expect(client.runs.claim).toHaveBeenCalledTimes(2);
      expect(client.runner.report).toHaveBeenCalledTimes(reports);
      expect(lines).toContain("claim: the claim gave a readable run or no run. The runner claims runs again.");
    });

    it("sends no report at the contract stop", async () => {
      const { claim, client, lease, lines } = claimOf();
      client.health.mockImplementationOnce(async () => {
        lease.gone = true;
        return { contract: "other" };
      });
      await claim.claim();
      expect(client.runner.report).toHaveBeenCalledTimes(1);
      expect(client.runner.report).toHaveBeenCalledWith(expect.objectContaining({ claimStop: null }));
      expect(lines.some((l) => l.startsWith(`claim: ${CONTRACT_STOP}.`))).toBe(true);
    });

    it("sends no report at the stop for an unreadable claim body", async () => {
      const { claim, client, lease, lines } = claimOf();
      client.runs.claim.mockImplementationOnce(async () => {
        lease.gone = true;
        throw new UnreadableBodyError(200, new SyntaxError("x"));
      });
      await claim.claim();
      expect(client.runner.report).toHaveBeenCalledTimes(1);
      expect(client.runner.report).toHaveBeenCalledWith(expect.objectContaining({ claimStop: null }));
      expect(lines.some((l) => l.startsWith("claim: The claim response body cannot be read as JSON: x."))).toBe(true);
    });
  });

  it("claims no run during the pause of a pending usage-limit wakeup, and reports the pause", async () => {
    const { claim, client, lines } = claimOf({ claims: [run()] });
    const limit = wakeup({ reason: "usage-limit", createdAt: iso(T0 - 60_000), dueAt: iso(T0 + 60 * 60_000) });
    claim.readPause([limit]);
    await claim.claim();
    expect(client.runs.claim).not.toHaveBeenCalled();
    expect(client.wakeups.pending).not.toHaveBeenCalled();
    expect(client.runner.report).toHaveBeenCalledWith(claimReport({
      claimStop: null,
      usageLimit: { since: iso(T0 - 60_000), resetsAt: iso(T0 + 60 * 60_000), limit: null },
    }));
    expect(lines).toContain(`usage limit: the runner claims no run and resumes no run until ${iso(T0 + 60 * 60_000)}.`);
  });

  it("holds the claims at the usage limit of a turn", async () => {
    const { claim, client } = claimOf({ claims: [run()] });
    claim.holdUsage(T0 + 60_000, "five_hour");
    expect(claim.usagePaused()).toBe(true);
    await claim.claim();
    expect(client.runs.claim).not.toHaveBeenCalled();
  });

  it("sends the host and the code version of the runner in each report, and null for each without them", async () => {
    const identity = { host: "devbox", code: { commit: "c".repeat(40), digest: null } };
    const sent = claimOf({ identity });
    await sent.claim.claim();
    expect(sent.client.runner.report).toHaveBeenCalledWith(expect.objectContaining(identity));
    const none = claimOf();
    await none.claim.claim();
    expect(none.client.runner.report).toHaveBeenCalledWith(expect.objectContaining({ host: null, code: null }));
  });

  it("sends host null for a runner with no host", async () => {
    const identity = { host: null, code: { commit: null, digest: "d".repeat(64) } };
    const { claim, client } = claimOf({ identity });
    await claim.claim();
    expect(client.runner.report).toHaveBeenCalledWith(expect.objectContaining({ host: null, code: identity.code }));
  });

  describe("the drain record (WT-818)", () => {
    it("claims no run while the record names this runner and until has not passed, and logs the drain once", async () => {
      const drain = drainOf();
      const { claim, client, lines } = claimOf({ claims: [run()], drain });
      await claim.claim();
      await claim.claim();
      expect(client.runs.claim).not.toHaveBeenCalled();
      expect(client.runner.get).toHaveBeenCalledOnce();
      expect(lines.filter((l) => l.startsWith("drain:"))).toEqual([
        `drain: the runner claims no run and resumes no run until ${drain.until}. The runs in progress go on.`,
      ]);
    });

    it("claims again when a read gives no record, and logs the end of the drain", async () => {
      const claimed = run({ kind: "chat", issue: null });
      const { claim, claimedIds, client, slots, lines } = claimOf({ claims: [claimed], drain: drainOf() });
      await claim.claim();
      expect(client.runs.claim).not.toHaveBeenCalled();
      client.runner.get.mockResolvedValue({ drain: null });
      await claim.readDrain();
      await claim.claim();
      expect(claimedIds).toContain(claimed.id);
      expect(lines).toContain("drain: the drain ended. The runner claims and resumes runs again.");
      await Promise.all(slots.claimTasks());
      await settled();
    });

    const usual: [string, RunnerDrain | null][] = [
      ["names another runner", drainOf({ runner: OTHER_RUNNER })],
      ["is null", null],
      ["has an until that passed", drainOf({ since: iso(T0 - DRAIN_MS - 1), until: iso(T0 - 1) })],
    ];
    it.each(usual)("claims as usual when the record %s", async (_case, drain) => {
      const claimed = run({ kind: "chat", issue: null });
      const { claim, claimedIds, slots, lines } = claimOf({ claims: [claimed], drain });
      expect(claim.drained()).toBe(false);
      await claim.claim();
      expect(claimedIds).toContain(claimed.id);
      expect(lines.filter((l) => l.startsWith("drain:"))).toEqual([]);
      await Promise.all(slots.claimTasks());
      await settled();
    });

    it("claims at the until of the record by the clock of the runner", async () => {
      const drain = drainOf();
      const claimed = run({ kind: "chat", issue: null });
      const { claim, claimedIds, slots, clock } = claimOf({ claims: [claimed], drain });
      await claim.claim();
      expect(slots.claimed(claimed.id)).toBe(false);
      clock.now = Date.parse(drain.until);
      await claim.claim();
      expect(claimedIds).toContain(claimed.id);
      await Promise.all(slots.claimTasks());
      await settled();
    });

    it("claims as usual when the record cannot be read, and logs the failure once", async () => {
      const claimed = run({ kind: "chat", issue: null });
      const { claim, claimedIds, client, slots, startRun, lines } = claimOf({ claims: [claimed] });
      client.runner.get.mockRejectedValue(new Error("HTTP 503"));
      await claim.readDrain();
      await claim.claim();
      await claim.readDrain();
      await Promise.all(slots.claimTasks());
      expect(startRun).toHaveBeenCalledWith(claimed, expect.anything(), expect.any(Function));
      expect(lines.filter((l) => l.startsWith("drain:"))).toEqual([
        "drain: the runner cannot read the drain record, so it claims and resumes runs as usual: Error: HTTP 503",
      ]);
      await Promise.all(slots.claimTasks());
      await settled();
    });

    it("keeps the drain record when a read fails during the drain, and claims at its until", async () => {
      const drain = drainOf();
      const claimed = run({ kind: "chat", issue: null });
      const { claim, claimedIds, client, slots, clock, lines } = claimOf({ claims: [claimed], drain });
      await claim.claim();
      client.runner.get.mockRejectedValue(new Error("HTTP 503"));
      await claim.readDrain();
      await claim.claim();
      expect(client.runs.claim).not.toHaveBeenCalled();
      clock.now = Date.parse(drain.until);
      await claim.readDrain();
      await claim.claim();
      expect(claimedIds).toContain(claimed.id);
      expect(lines.filter((l) => l.startsWith("drain:"))).toEqual([
        `drain: the runner claims no run and resumes no run until ${drain.until}. The runs in progress go on.`,
        "drain: the runner cannot read the drain record, so it keeps the drain record of the last read: Error: HTTP 503",
        "drain: the drain ended. The runner claims and resumes runs again.",
      ]);
      await Promise.all(slots.claimTasks());
      await settled();
    });

    it("logs the drain once over a read that failed, and logs the end when a read then gives no record", async () => {
      const drain = drainOf();
      const claimed = run({ kind: "chat", issue: null });
      const { claim, claimedIds, client, slots, lines } = claimOf({ claims: [claimed], drain });
      await claim.claim();
      client.runner.get.mockRejectedValueOnce(new Error("HTTP 503"));
      await claim.readDrain();
      await claim.claim();
      await claim.readDrain();
      await claim.claim();
      expect(client.runs.claim).not.toHaveBeenCalled();
      client.runner.get.mockResolvedValue({ drain: null });
      await claim.readDrain();
      await claim.claim();
      expect(claimedIds).toContain(claimed.id);
      expect(lines.filter((l) => l.startsWith("drain:"))).toEqual([
        `drain: the runner claims no run and resumes no run until ${drain.until}. The runs in progress go on.`,
        "drain: the runner cannot read the drain record, so it keeps the drain record of the last read: Error: HTTP 503",
        "drain: the drain ended. The runner claims and resumes runs again.",
      ]);
      await Promise.all(slots.claimTasks());
      await settled();
    });
  });

  it("fails an unreadable run, and tries again at the next claim when the fail fails", async () => {
    const { claim, client } = claimOf({ claims: [unreadableRun("run-9")] });
    client.runs.failUnreadable.mockRejectedValueOnce(new Error("down"));
    await claim.claim();
    expect(claim.unfailed("run-9")).toBe(true);
    await claim.claim();
    expect(client.runs.failUnreadable).toHaveBeenCalledTimes(2);
    expect(claim.unfailed("run-9")).toBe(false);
  });

  it("stops the claims on a claimed run with no readable ID until the retry", async () => {
    const claimed = run();
    const { claim, client, slots, clock } = claimOf({ claims: [unreadableRun(null), claimed] });
    await claim.claim();
    await claim.claim();
    expect(slotClaims(client)).toHaveLength(1);
    expect(client.runner.report).toHaveBeenLastCalledWith(expect.objectContaining({ claimStop: expect.objectContaining({ retryAt: iso(T0 + 60_000) }) }));
    clock.now = T0 + 60_000;
    await claim.claim();
    expect(slotClaims(client)).toHaveLength(3);
    expect(slots.claimed(claimed.id)).toBe(true);
    expect(client.runner.report).toHaveBeenLastCalledWith(claimReport({ claimStop: null, usageLimit: null }));
    await Promise.all(slots.claimTasks());
    await settled();
  });

  it("logs an unreadable run once", () => {
    const { claim, lines } = claimOf();
    claim.skipUnreadable("resume", unreadableRun("run-9"));
    claim.skipUnreadable("heartbeat check", unreadableRun("run-9"));
    expect(lines).toHaveLength(1);
  });

  describe("the shape of a handoff run (ADR 0031)", () => {
    const claimRun = async (claimed: Run, watch = watchWithRuns(), pick?: PickShape, maxHandoffRounds = 2) => {
      const out = claimOf({ claims: [claimed], watch, maxHandoffRounds, ...(pick ? { pick } : {}) });
      await out.claim.claim();
      await Promise.all(out.slots.claimTasks());
      await settled();
      return out;
    };

    it("picks the shape with the flag of the watch, the worktree, the base of the PR and the issue, and writes it before the turn", async () => {
      const claimed = run({ kind: "handoff" });
      const { client, startRun, handoffShape, lines } = await claimRun(claimed, watchWithRuns({ fullHandoff: true }), async () => USER_SHAPE);
      expect(handoffShape).toHaveBeenCalledWith(
        claimed.id,
        { fullHandoff: true, worktree: "/repo/.worktrees/wt-12", base: "origin/main", title: "Store the runs", description: "Keep each run in SQLite.", table: FIXTURE_TABLE },
        expect.any(AbortSignal),
      );
      expect(client.runs.update).toHaveBeenCalledWith(claimed.id, { handoffShape: USER_SHAPE, runner: RUNNER });
      expect(client.runs.update.mock.invocationCallOrder[0]!).toBeLessThan(startRun.mock.invocationCallOrder[0]!);
      expect(lines).toContain(`run ${claimed.id}: the handoff shape is shots (user) and full (user), at most 2 review rounds`);
    });

    it("starts a run of a watch with fullHandoff with the shape shots and full of the user, and calls no Jev", async () => {
      const jev = { routing: vi.fn(), extraction: vi.fn(), injection: vi.fn(), handoff: vi.fn(async () => ({ model: "jev-latest@1.14.0", pOutput: 0.95, pLight: 0.95 })) } satisfies JevPort;
      const lineCounts = async () => ({ files: [{ path: "packages/web/src/App.tsx", added: 3, removed: 1 }], paths: ["packages/web/src/App.tsx"] });
      const pick = createHandoffShape({ jev, maxRounds: () => 2, testPaths: () => DEFAULT_TEAM_SETTINGS.testPaths, reviewPaths: () => [], thresholds: () => ({ output: 0.8, light: 0.8, skimMaxLines: 50 }), lineCounts, log: () => {} });
      const claimed = run({ kind: "handoff", handoffShape: null });
      const out = await claimRun(claimed, watchWithRuns({ fullHandoff: true }), pick);
      const stored = out.client.runs.update.mock.calls.find(([, patch]) => "handoffShape" in patch)![1].handoffShape as HandoffShape;
      expect(stored).toEqual(USER_SHAPE);
      expect(jev.handoff).not.toHaveBeenCalled();
      const [started, input] = out.startRun.mock.calls[0]! as unknown as [Run, { prompt: string }];
      expect(started.handoffShape).toEqual(USER_SHAPE);
      expect(input.prompt).toContain("Proof: shots. Review: full.");
      expect(input.prompt).toContain(block("full-review"));
      expect(input.prompt).not.toContain(block("light-review"));
    });

    // The claimed run has no shape on a first start.
    it("starts a first start with the blocks of the shape that Jev picked, the shape that it stores", async () => {
      const jev = { routing: vi.fn(), extraction: vi.fn(), injection: vi.fn(), handoff: vi.fn(async () => ({ model: "jev-latest@1.14.0", pOutput: 0.9, pLight: 0.9 })) } satisfies JevPort;
      // Over a skimMaxLines of 50, so the size rule does not apply.
      const lineCounts = async () => ({ files: [{ path: "packages/runner/src/claim.ts", added: 60, removed: 1 }], paths: ["packages/runner/src/claim.ts"] });
      const pick = createHandoffShape({ jev, maxRounds: () => 2, testPaths: () => DEFAULT_TEAM_SETTINGS.testPaths, reviewPaths: () => ["docs/adrs/**"], thresholds: () => ({ output: 0.8, light: 0.8, skimMaxLines: 50 }), lineCounts, log: () => {} });
      const claimed = run({ kind: "handoff", handoffShape: null });
      const out = claimOf({ claims: [claimed], pick });
      await out.claim.claim();
      await Promise.all(out.slots.claimTasks());
      await settled();
      const stored = out.client.runs.update.mock.calls.find(([, patch]) => "handoffShape" in patch)![1].handoffShape as HandoffShape;
      expect(stored).toMatchObject({ proof: "output", proofReason: "jev", review: "light", reviewReason: "jev", pOutput: 0.9, pLight: 0.9 });
      const [started, input] = out.startRun.mock.calls[0]! as unknown as [Run, { prompt: string }];
      expect(started.handoffShape).toEqual(stored);
      expect(input.prompt).not.toContain("/handoff-pr 9");
      expect(input.prompt).toContain("Proof: output. Review: light.");
      expect(input.prompt).toContain(block("light-review"));
      expect(input.prompt).toContain(block("output-proof"));
      expect(input.prompt).not.toContain(block("full-review"));
      expect(input.prompt).not.toContain(block("shots-proof"));
    });

    // The blocks and the shape table come from the bundle version of each claim (WT-949): a new version changes the next
    // run, with no restart of the runner, and the turn loads the version of the claim.
    it("picks the shape and builds the first message from the handoff files of the bundle version of each claim", async () => {
      const jev = { routing: vi.fn(), extraction: vi.fn(), injection: vi.fn(), handoff: vi.fn(async () => ({ model: "jev-latest@1.14.0", pOutput: 0.9, pLight: 0.5 })) } satisfies JevPort;
      const lineCounts = async () => ({ files: [{ path: "packages/runner/src/claim.ts", added: 3, removed: 1 }], paths: ["packages/runner/src/claim.ts"] });
      const pick = createHandoffShape({ jev, maxRounds: () => 2, testPaths: () => DEFAULT_TEAM_SETTINGS.testPaths, reviewPaths: () => [], thresholds: () => ({ output: 0.8, light: 0.8, skimMaxLines: 50 }), lineCounts, log: () => {} });
      // Version 2: a new close block. Version 3: the size rule also needs a sure light review.
      const close = "## E. Close\n\nClose the round of PR #{{pr}} and stop.";
      const sized = { ...FIXTURE_TABLE, rules: { ...FIXTURE_TABLE.rules, review: FIXTURE_TABLE.rules.review.map((r) => (r.reason === "size" ? { ...r, when: [...r.when, "light" as const] } : r)) } };
      const v2 = fixtureHandoffFiles({ blocks: { close } });
      const v3 = fixtureHandoffFiles({ table: sized, blocks: { close } });
      const versions: BundleVersion[] = [v2, v3].map((files, i) => ({ id: `v${i + 2}`, bundle: "wt", number: i + 2, note: "", createdAt: iso(T0), files: [...files, ...FIXTURE_SKILLS] }));
      const configs = createHandoffConfigs({ log: () => {} });
      // The current version of the bundle of the team.
      let current = versions[0]!;
      const handoffBundle = async () => {
        const result = configs.forVersion(current);
        if ("error" in result) throw new Error(result.error);
        return { version: current, config: result.config };
      };
      const claims: Run[] = [run({ id: "r1", kind: "handoff", handoffShape: null })];
      const out = claimOf({ claims, pick, handoffBundle });
      await out.claim.claim();
      await Promise.all(out.slots.claimTasks());
      await settled();
      // A person saves version 3, and the same runner claims the next run.
      current = versions[1]!;
      claims.push(run({ id: "r2", kind: "handoff", handoffShape: null, issue: "WT-13" }));
      await out.claim.claim();
      await Promise.all(out.slots.claimTasks());
      await settled();
      const starts = out.startRun.mock.calls as unknown as [Run, { prompt: string; bundle?: BundleVersion }][];
      expect(starts.map(([r]) => [r.id, r.handoffShape?.review, r.handoffShape?.reviewReason])).toEqual([
        ["r1", "skim", "size"],
        ["r2", "full", "jev-unsure"],
      ]);
      expect(starts[0]![1].prompt).toContain("Close the round of PR #9 and stop.");
      expect(starts[0]![1].prompt).not.toContain(block("close"));
      expect(starts[1]![1].prompt).toContain(block("full-review"));
      expect(starts.map(([, input]) => input.bundle?.id)).toEqual(["v2", "v3"]);
    });

    it("stores the code lines and the test lines of the pick in the handoff_shape of the run", async () => {
      const jev = { routing: vi.fn(), extraction: vi.fn(), injection: vi.fn(), handoff: vi.fn(async () => ({ model: "jev-latest@1.14.0", pOutput: 0.9, pLight: 0.5 })) } satisfies JevPort;
      const files = [
        { path: "packages/runner/src/claim.ts", added: 30, removed: 10 },
        { path: "packages/runner/test/claim.test.ts", added: 110, removed: 10 },
      ];
      const lineCounts = async () => ({ files, paths: files.map((f) => f.path) });
      const pick = createHandoffShape({ jev, maxRounds: () => 2, testPaths: () => DEFAULT_TEAM_SETTINGS.testPaths, reviewPaths: () => [], thresholds: () => ({ output: 0.8, light: 0.8, skimMaxLines: 50 }), lineCounts, log: () => {} });
      const out = claimOf({ claims: [run({ kind: "handoff", handoffShape: null })], pick });
      await out.claim.claim();
      await Promise.all(out.slots.claimTasks());
      await settled();
      const stored = out.client.runs.update.mock.calls.find(([, patch]) => "handoffShape" in patch)![1].handoffShape as HandoffShape;
      expect(stored).toMatchObject({ review: "skim", reviewReason: "size", codeLines: 40, testLines: 120 });
    });

    it("starts a first start of a small branch with the skim block and only proof-pr, the shape that it stores (WT-825)", async () => {
      const jev = { routing: vi.fn(), extraction: vi.fn(), injection: vi.fn(), handoff: vi.fn(async () => ({ model: "jev-latest@1.14.0", pOutput: 0.9, pLight: 0.5 })) } satisfies JevPort;
      const lineCounts = async () => ({ files: [{ path: "packages/runner/src/claim.ts", added: 3, removed: 1 }], paths: ["packages/runner/src/claim.ts"] });
      const pick = createHandoffShape({ jev, maxRounds: () => 2, testPaths: () => DEFAULT_TEAM_SETTINGS.testPaths, reviewPaths: () => ["docs/adrs/**"], thresholds: () => ({ output: 0.8, light: 0.8, skimMaxLines: 50 }), lineCounts, log: () => {} });
      const claimed = run({ kind: "handoff", handoffShape: null });
      const out = claimOf({ claims: [claimed], pick });
      await out.claim.claim();
      await Promise.all(out.slots.claimTasks());
      await settled();
      const stored = out.client.runs.update.mock.calls.find(([, patch]) => "handoffShape" in patch)![1].handoffShape as HandoffShape;
      expect(stored).toMatchObject({ proof: "output", proofReason: "jev", review: "skim", reviewReason: "size", pOutput: 0.9, pLight: 0.5 });
      const [started, input] = out.startRun.mock.calls[0]! as unknown as [Run, { prompt: string }];
      expect(started.handoffShape).toEqual(stored);
      expect(input.prompt).toContain("Proof: output. Review: skim.");
      expect(input.prompt).toContain(block("skim-review"));
      expect(input.prompt).not.toContain(block("light-review"));
      expect(input.prompt).not.toContain(block("full-review"));
    });

    it("keeps the shape that a run stored: no second pick and no second write", async () => {
      const claimed = run({ kind: "handoff", handoffShape: SHAPE });
      const { client, startRun, handoffShape } = await claimRun(claimed);
      expect(handoffShape).not.toHaveBeenCalled();
      expect(client.runs.update).not.toHaveBeenCalledWith(claimed.id, expect.objectContaining({ handoffShape: expect.anything() }));
      expect(startRun).toHaveBeenCalledWith(claimed, expect.objectContaining({ kind: "handoff", prompt: expect.stringContaining("Proof: output. Review: light.") }), expect.any(Function));
    });

    // A stored shape with no round cap: the first message gets the cap of the current settings, and the stored shape
    // keeps null. A shape from before WT-921 has no cap, and a run that goes back to the queue keeps it (WT-921 N2).
    for (const cap of [0, 5]) {
      it(`gives a stored shape with no round cap the maxHandoffRounds ${cap} of the settings, and logs it`, async () => {
        const claimed = run({ kind: "handoff", handoffShape: { ...SHAPE, maxRounds: null } });
        const { client, startRun, handoffShape, lines } = await claimRun(claimed, watchWithRuns(), undefined, cap);
        expect(handoffShape).not.toHaveBeenCalled();
        expect(client.runs.update).not.toHaveBeenCalledWith(claimed.id, expect.objectContaining({ handoffShape: expect.anything() }));
        const [started, input] = startRun.mock.calls[0]! as unknown as [Run, { prompt: string }];
        expect(started.handoffShape).toEqual({ ...SHAPE, maxRounds: null });
        const flat = input.prompt.replace(/\s+/g, " ");
        expect(flat).toContain(`Proof: output. Review: light. Cap: ${cap}.`);
        expect(flat).toContain(`Fix for ${cap} rounds at most.`);
        expect(input.prompt).toContain(block("light-review", cap));
        expect(lines).toContain(`run ${claimed.id}: the stored handoff shape has no round cap, so the cap comes from max_handoff_rounds of the settings: at most ${cap} review rounds`);
      });
    }

    it("logs no cap line for a stored shape with a round cap, and keeps its cap", async () => {
      const claimed = run({ kind: "handoff", handoffShape: { ...SHAPE, maxRounds: 3 } });
      const { startRun, lines } = await claimRun(claimed, watchWithRuns(), undefined, 0);
      const [, input] = startRun.mock.calls[0]! as unknown as [Run, { prompt: string }];
      expect(input.prompt).toContain("Cap: 3.");
      expect(lines.some((line) => line.includes("has no round cap"))).toBe(false);
    });

    // A run that went back to the queue before its agent started keeps its stored shape. A push after the pick moves
    // HEAD past the stored range, so the claim picks again and the new shape replaces the stored shape (WT-1023).
    describe("a stored shape behind HEAD (WT-1023)", () => {
      const T = "7".repeat(40);
      const U = "8".repeat(40);
      const RANGED: HandoffShape = { ...SHAPE, range: { from: "6".repeat(40), to: T, commits: [T], files: null } };
      const claimAt = async (claimed: Run, head: () => Promise<string | null>, pick: HandoffShape = USER_SHAPE) => {
        const github = fakeGitHub();
        github.head.mockImplementation(head);
        const out = claimOf({ claims: [claimed], github, pick: async () => pick });
        await out.claim.claim();
        await Promise.all(out.slots.claimTasks());
        await settled();
        return { ...out, github };
      };
      const picked = "the handoff shape is shots (user) and full (user), at most 2 review rounds";

      it("keeps a stored shape with no range when HEAD moved: no read of HEAD, no pick, no write, no line", async () => {
        const claimed = run({ kind: "handoff", handoffShape: SHAPE });
        const { client, github, handoffShape, startRun, lines } = await claimAt(claimed, async () => U);
        expect(github.head).not.toHaveBeenCalledWith(expect.objectContaining({ ref: "HEAD" }));
        expect(handoffShape).not.toHaveBeenCalled();
        expect(client.runs.update).not.toHaveBeenCalledWith(claimed.id, expect.objectContaining({ handoffShape: expect.anything() }));
        expect(startRun).toHaveBeenCalledWith(claimed, expect.anything(), expect.any(Function));
        expect(lines.some((line) => line.includes("handoff"))).toBe(false);
      });

      it("keeps a stored shape whose range ends at HEAD: no pick, no write, no line", async () => {
        const claimed = run({ kind: "handoff", handoffShape: RANGED });
        const { client, github, handoffShape, startRun, lines } = await claimAt(claimed, async () => T);
        expect(github.head).toHaveBeenCalledWith({ cwd: "/repo/.worktrees/wt-12", ref: "HEAD" });
        expect(github.fastForward.mock.invocationCallOrder[0]!).toBeLessThan(github.head.mock.invocationCallOrder[0]!);
        expect(handoffShape).not.toHaveBeenCalled();
        expect(client.runs.update).not.toHaveBeenCalledWith(claimed.id, expect.objectContaining({ handoffShape: expect.anything() }));
        expect(startRun).toHaveBeenCalledWith(claimed, expect.anything(), expect.any(Function));
        expect(lines.some((line) => line.includes("handoff"))).toBe(false);
      });

      it("picks again when HEAD moved past the stored range, writes the new shape, and starts with its blocks", async () => {
        const claimed = run({ kind: "handoff", handoffShape: RANGED });
        const { client, handoffShape, startRun, lines } = await claimAt(claimed, async () => U);
        expect(handoffShape).toHaveBeenCalledOnce();
        expect(client.runs.update).toHaveBeenCalledWith(claimed.id, { handoffShape: USER_SHAPE, runner: RUNNER });
        expect(client.runs.update.mock.invocationCallOrder[0]!).toBeLessThan(startRun.mock.invocationCallOrder[0]!);
        const [started, input] = startRun.mock.calls[0]! as unknown as [Run, { prompt: string }];
        expect(started.handoffShape).toEqual(USER_SHAPE);
        expect(input.prompt).toContain("Proof: shots. Review: full.");
        expect(input.prompt).toContain(block("full-review"));
        expect(input.prompt).not.toContain(block("light-review"));
        expect(lines.filter((line) => line.includes("handoff"))).toEqual([
          `run ${claimed.id}: the stored handoff range ends at 7777777, and HEAD is 8888888, so the claim picks the shape again: ${picked}`,
        ]);
      });

      for (const [name, head, reason] of [
        ["fails", async () => { throw new Error("git rev-parse failed: bad object"); }, "git rev-parse failed: bad object"],
        ["gives no commit", async () => null, "no commit"],
      ] as const) {
        it(`picks again when the read of HEAD ${name}, and logs one line`, async () => {
          const claimed = run({ kind: "handoff", handoffShape: RANGED });
          const { client, handoffShape, startRun, lines } = await claimAt(claimed, head);
          expect(handoffShape).toHaveBeenCalledOnce();
          expect(client.runs.update).toHaveBeenCalledWith(claimed.id, { handoffShape: USER_SHAPE, runner: RUNNER });
          expect(startRun).toHaveBeenCalledOnce();
          expect(lines.filter((line) => line.includes("handoff"))).toEqual([
            `run ${claimed.id}: the stored handoff range ends at 7777777, and the runner cannot read HEAD (${reason}), so the claim picks the shape again: ${picked}`,
          ]);
        });
      }

      it("fails the run with the error that names the write when the write of the new shape fails", async () => {
        const claimed = run({ kind: "handoff", handoffShape: RANGED });
        const github = fakeGitHub();
        github.head.mockResolvedValue(U);
        const out = claimOf({ claims: [claimed], github });
        out.client.runs.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => {
          if ("handoffShape" in patch) throw new Error("HTTP 500");
        });
        await out.claim.claim();
        await Promise.all(out.slots.claimTasks());
        await settled();
        expect(out.startRun).not.toHaveBeenCalled();
        expect(out.client.runs.update).toHaveBeenCalledWith(claimed.id, {
          status: "failed",
          error: "the write of the handoff shape failed: HTTP 500",
          runner: RUNNER,
        });
      });

      // The size rule gave skim on the lines of the branch at the head of the pick. A push after it can pass skimMaxLines.
      const SKIM: HandoffShape = { ...SHAPE, review: "skim", reviewReason: "size", reviewPaths: [] };

      it("writes the head of the pick in a skim of the size rule with no range", async () => {
        const claimed = run({ kind: "handoff" });
        const { client, startRun } = await claimAt(claimed, async () => T, SKIM);
        expect(client.runs.update).toHaveBeenCalledWith(claimed.id, { handoffShape: { ...SKIM, head: T }, runner: RUNNER });
        expect((startRun.mock.calls[0]! as unknown as [Run])[0].handoffShape).toEqual({ ...SKIM, head: T });
      });

      it("writes a skim of the size rule with no head when the read of HEAD fails", async () => {
        const claimed = run({ kind: "handoff" });
        const { client, startRun } = await claimAt(claimed, async () => { throw new Error("git rev-parse failed: bad object"); }, SKIM);
        expect(client.runs.update).toHaveBeenCalledWith(claimed.id, { handoffShape: SKIM, runner: RUNNER });
        expect(startRun).toHaveBeenCalledOnce();
      });

      it("keeps a stored skim of the size rule whose head is HEAD: no pick, no write, no line", async () => {
        const claimed = run({ kind: "handoff", handoffShape: { ...SKIM, head: T } });
        const { client, handoffShape, startRun, lines } = await claimAt(claimed, async () => T);
        expect(handoffShape).not.toHaveBeenCalled();
        expect(client.runs.update).not.toHaveBeenCalledWith(claimed.id, expect.objectContaining({ handoffShape: expect.anything() }));
        expect(startRun).toHaveBeenCalledWith(claimed, expect.anything(), expect.any(Function));
        expect(lines.some((line) => line.includes("handoff"))).toBe(false);
      });

      for (const [name, stored, reason] of [
        ["HEAD moved past the head of the pick", { ...SKIM, head: T }, "the stored skim of the size rule is of 7777777"],
        ["the stored skim has no head of the pick", SKIM, "the stored skim of the size rule has no head of the pick"],
      ] as const) {
        it(`picks again a skim of the size rule with no range when ${name}, and logs one line`, async () => {
          const claimed = run({ kind: "handoff", handoffShape: stored });
          const { client, handoffShape, startRun, lines } = await claimAt(claimed, async () => U);
          expect(handoffShape).toHaveBeenCalledOnce();
          expect(client.runs.update).toHaveBeenCalledWith(claimed.id, { handoffShape: USER_SHAPE, runner: RUNNER });
          expect((startRun.mock.calls[0]! as unknown as [Run])[0].handoffShape).toEqual(USER_SHAPE);
          expect(lines.filter((line) => line.includes("handoff"))).toEqual([
            `run ${claimed.id}: ${reason}, and HEAD is 8888888, so the claim picks the shape again: ${picked}`,
          ]);
        });
      }

      it("keeps a stored skim of the size rule of a run with an Agent SDK session, also when HEAD moved", async () => {
        const claimed = run({ kind: "handoff", handoffShape: { ...SKIM, head: T }, sdkSessionId: "s-1" });
        const { handoffShape, lines } = await claimAt(claimed, async () => U);
        expect(handoffShape).not.toHaveBeenCalled();
        expect(lines.some((line) => line.includes("handoff"))).toBe(false);
      });

      // Out of WT-1023: a resume of a run with a session keeps its shape, and the api refuses another shape for it.
      it("keeps the stored shape of a run with an Agent SDK session, also when HEAD moved", async () => {
        const claimed = run({ kind: "handoff", handoffShape: RANGED, sdkSessionId: "s-1" });
        const { client, handoffShape, lines } = await claimAt(claimed, async () => U);
        expect(handoffShape).not.toHaveBeenCalled();
        expect(client.runs.update).not.toHaveBeenCalledWith(claimed.id, expect.objectContaining({ handoffShape: expect.anything() }));
        expect(lines.some((line) => line.includes("handoff"))).toBe(false);
      });
    });

    it("fails the run with an error that names the write when the write of the shape fails, and starts no turn", async () => {
      const claimed = run({ kind: "handoff" });
      const out = claimOf({ claims: [claimed] });
      out.client.runs.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => {
        if ("handoffShape" in patch) throw new Error("HTTP 500");
      });
      await out.claim.claim();
      await Promise.all(out.slots.claimTasks());
      await settled();
      expect(out.startRun).not.toHaveBeenCalled();
      expect(out.client.runs.update).toHaveBeenCalledWith(claimed.id, {
        status: "failed",
        error: "the write of the handoff shape failed: HTTP 500",
        runner: RUNNER,
      });
    });

    // The runner has no handoff files of its own (ADR 0031, ADR 0034): a version with no handoff config fails the run at
    // the claim, with no pick and no turn.
    for (const [name, files, error] of [
      ["no handoff files", FIXTURE_SKILLS, "No handoff files: version 4 of bundle wt has no handoff files. A handoff run needs them: write them in /bundles/wt."],
      [
        "handoff files that fail the checks, and no last good version",
        [...fixtureHandoffFiles({ blocks: { close: "Close {{sha}}." } }), ...FIXTURE_SKILLS],
        "No handoff files: the handoff files of version 4 of bundle wt fail the checks, and the runner has no good version of the bundle since its start: the block handoff/close.md has the unknown placeholder {{sha}}. A handoff run needs them: write them in /bundles/wt.",
      ],
    ] as const) {
      it(`fails the run at the claim for a version with ${name}: the error names the version, the bundle and /bundles/wt`, async () => {
        const { fake, client } = fakeClient();
        fake.teams.bundle.mockResolvedValue(bundleVersion({ number: 4, files: [...files] }));
        const bundles = createBundles({ client, team: "WT", root: "/bundles", fs: memoryBundleFs(), log: () => {} });
        const claimed = run({ kind: "handoff", handoffShape: null });
        const out = claimOf({ claims: [claimed], handoffBundle: bundles.handoff });
        await out.claim.claim();
        await Promise.all(out.slots.claimTasks());
        await settled();
        expect(out.handoffShape).not.toHaveBeenCalled();
        expect(out.startRun).not.toHaveBeenCalled();
        expect(out.client.runs.update).toHaveBeenCalledWith(claimed.id, { status: "failed", error, runner: RUNNER });
      });
    }

    it("starts no turn when the write of the shape answers that the turn is of another runner, and the error names the write", async () => {
      const claimed = run({ kind: "handoff" });
      const out = claimOf({ claims: [claimed] });
      out.client.runs.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => {
        if ("handoffShape" in patch) throw new ApiRequestError(409, { error: RUN_TURN_OF_OTHER_RUNNER });
      });
      await out.claim.claim();
      await Promise.all(out.slots.claimTasks());
      await settled();
      expect(out.client.runs.update).toHaveBeenCalledWith(claimed.id, { handoffShape: SHAPE, runner: RUNNER });
      expect(out.startRun).not.toHaveBeenCalled();
      expect(out.client.runs.update).toHaveBeenCalledWith(claimed.id, expect.objectContaining({
        status: "failed",
        error: expect.stringMatching(/^the write of the handoff shape failed: /),
      }));
    });

    it("keeps a stop at the write of the shape as a stop: no fail write", async () => {
      const claimed = run({ kind: "handoff" });
      const out = claimOf({ claims: [claimed] });
      out.client.runs.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => {
        if ("handoffShape" in patch) throw new ApiRequestError(409, { error: RUN_IS_STOPPED });
      });
      await out.claim.claim();
      await Promise.all(out.slots.claimTasks());
      await settled();
      expect(out.startRun).not.toHaveBeenCalled();
      expect(out.client.runs.update).not.toHaveBeenCalledWith(claimed.id, expect.objectContaining({ status: "failed" }));
      expect(out.lines).toContain(`run ${claimed.id}: the user stopped the run before its turn. The runner starts no turn.`);
    });

    describe("the branch before the pick (WT-833)", () => {
      const WORKTREE = "/repo/.worktrees/wt-12";
      const BRANCH = "greg/wt-12-store-the-runs";
      // The 300-line case of the issue is pinned with real git in handoff-shape.test.ts. These fakes pin the order and the
      // diverged row.
      const claimMoved = async (claimed: Run, moved: { ahead: number; behind: number }) => {
        const github = fakeGitHub();
        github.fastForward.mockResolvedValueOnce(moved);
        const out = claimOf({ claims: [claimed], github });
        await out.claim.claim();
        await Promise.all(out.slots.claimTasks());
        await settled();
        return out;
      };

      for (const moved of [{ ahead: 0, behind: 0 }, { ahead: 0, behind: 2 }, { ahead: 3, behind: 0 }]) {
        it(`fast-forwards the branch before the pick and starts the run: ${moved.ahead} ahead, ${moved.behind} behind`, async () => {
          const claimed = run({ kind: "handoff", handoffShape: null });
          const { github, handoffShape, startRun, fetchOrigin } = await claimMoved(claimed, moved);
          expect(github.fastForward).toHaveBeenCalledWith({ cwd: WORKTREE, branch: BRANCH });
          expect(fetchOrigin.mock.invocationCallOrder[0]!).toBeLessThan(github.fastForward.mock.invocationCallOrder[0]!);
          expect(github.fastForward.mock.invocationCallOrder[0]!).toBeLessThan(handoffShape.mock.invocationCallOrder[0]!);
          expect(startRun).toHaveBeenCalledOnce();
        });
      }

      it("fast-forwards the branch also when the run has a stored shape", async () => {
        const claimed = run({ kind: "handoff", handoffShape: SHAPE });
        const { github, handoffShape, startRun } = await claimMoved(claimed, { ahead: 0, behind: 2 });
        expect(github.fastForward).toHaveBeenCalledWith({ cwd: WORKTREE, branch: BRANCH });
        expect(github.fastForward.mock.invocationCallOrder[0]!).toBeLessThan(startRun.mock.invocationCallOrder[0]!);
        expect(handoffShape).not.toHaveBeenCalled();
      });

      for (const shape of [null, SHAPE]) {
        it(`fails a diverged branch with the error of the answer path: no pick, no shape write, no turn (stored shape: ${shape !== null})`, async () => {
          const claimed = run({ kind: "handoff", handoffShape: shape });
          const { client, handoffShape, startRun } = await claimMoved(claimed, { ahead: 1, behind: 2 });
          expect(handoffShape).not.toHaveBeenCalled();
          expect(startRun).not.toHaveBeenCalled();
          expect(client.runs.update).not.toHaveBeenCalledWith(claimed.id, expect.objectContaining({ handoffShape: expect.anything() }));
          expect(client.runs.update).toHaveBeenCalledWith(claimed.id, {
            status: "failed",
            error:
              `${BRANCH} and origin/${BRANCH} diverged: 1 local commits are not on origin, and ` +
              `origin has 2 commits that the branch does not have. Merge or rebase the branch in ${WORKTREE}, then start the run again.`,
            runner: RUNNER,
          });
        });
      }
    });

    it("picks no shape for an answer or a merge run", async () => {
      for (const kind of ["answer", "merge"] as const) {
        const { handoffShape } = await claimRun(run({ kind }));
        expect(handoffShape).not.toHaveBeenCalled();
      }
    });
  });

  describe("the branch before the merge turn (WT-833)", () => {
    const WORKTREE = "/repo/.worktrees/wt-12";
    const BRANCH = "greg/wt-12-store-the-runs";
    const claimMoved = async (claimed: Run, moved: { ahead: number; behind: number }) => {
      const github = fakeGitHub();
      github.fastForward.mockResolvedValueOnce(moved);
      const out = claimOf({ claims: [claimed], github });
      await out.claim.claim();
      await Promise.all(out.slots.claimTasks());
      await settled();
      return out;
    };

    for (const moved of [{ ahead: 0, behind: 0 }, { ahead: 0, behind: 2 }, { ahead: 3, behind: 0 }]) {
      it(`fast-forwards the branch after the fetch and before the turn: ${moved.ahead} ahead, ${moved.behind} behind`, async () => {
        const claimed = run({ kind: "merge" });
        const { github, startRun, fetchOrigin } = await claimMoved(claimed, moved);
        expect(github.fastForward).toHaveBeenCalledWith({ cwd: WORKTREE, branch: BRANCH });
        expect(fetchOrigin.mock.invocationCallOrder[0]!).toBeLessThan(github.fastForward.mock.invocationCallOrder[0]!);
        expect(github.fastForward.mock.invocationCallOrder[0]!).toBeLessThan(startRun.mock.invocationCallOrder[0]!);
        expect(startRun).toHaveBeenCalledOnce();
      });
    }

    it("fails a diverged branch with the error of the answer path: no turn", async () => {
      const claimed = run({ kind: "merge" });
      const { client, startRun } = await claimMoved(claimed, { ahead: 1, behind: 2 });
      expect(startRun).not.toHaveBeenCalled();
      expect(client.runs.update).toHaveBeenCalledWith(claimed.id, {
        status: "failed",
        error:
          `${BRANCH} and origin/${BRANCH} diverged: 1 local commits are not on origin, and ` +
          `origin has 2 commits that the branch does not have. Merge or rebase the branch in ${WORKTREE}, then start the run again.`,
        runner: RUNNER,
      });
    });
  });

  // The first message of a run gets the digest of its watch (WT-948).
  describe("the digest of the watch", () => {
    const HEAD = "9f8e7d6c5b4a39281706f5e4d3c2b1a098765432";
    const answer: DigestItem = {
      kind: "answer",
      at: "2026-11-15T14:02:00.000Z",
      run: { id: "1a2b3c4d-0000-4000-8000-000000000000", kind: "merge" },
      head: HEAD,
      question: "Take unscoped?",
      option: "unscoped",
      text: "take unscoped",
      answeredBy: "user",
      via: "overseer",
    };
    const runEnd: DigestItem = { kind: "run-end", at: "2026-11-15T15:00:00.000Z", run: { id: "5e6f7a8b-0000-4000-8000-000000000000", kind: "dev" }, head: HEAD, status: "done", text: "Opened the PR." };
    const claimDigest = async (claimed: Run, digest: DigestItem[] | Error) => {
      const out = claimOf({ claims: [claimed], ...(Array.isArray(digest) ? { digest } : {}) });
      if (digest instanceof Error) out.client.watches.digest.mockRejectedValueOnce(digest);
      await out.claim.claim();
      await Promise.all(out.slots.claimTasks());
      await settled();
      const calls = out.startRun.mock.calls as unknown as [Run, { prompt: string }][];
      return { ...out, prompt: calls[0]?.[1].prompt ?? "" };
    };

    it("gives a merge run the answer of an earlier run, with the run and the head, after the steps and before the message of the user", async () => {
      const claimed = run({ id: "run9", kind: "merge", prompt: "merge it" });
      const { client, prompt } = await claimDigest(claimed, [answer]);
      expect(client.watches.digest).toHaveBeenCalledWith("w1", { before: "run9" });
      const line = '- 2026-11-15 14:02, merge run 1a2b3c4 at head 9f8e7d6: question "Take unscoped?". Answer: unscoped (user, via overseer): "take unscoped".';
      expect(prompt).toContain(line);
      expect(prompt.indexOf("Earlier on this watch:")).toBeGreaterThan(prompt.indexOf("#9"));
      expect(prompt.indexOf(line)).toBeLessThan(prompt.indexOf("Message from the user:"));
      expect(prompt.endsWith("merge it")).toBe(true);
    });

    it("gives a handoff run no run end", async () => {
      const { prompt } = await claimDigest(run({ kind: "handoff" }), [answer, runEnd]);
      expect(prompt).toContain("Take unscoped?");
      expect(prompt).not.toContain("Opened the PR.");
    });

    for (const kind of ["dev", "scoping", "answer"] as const) {
      it(`gives a ${kind} run the whole digest`, async () => {
        const { prompt } = await claimDigest(run({ kind }), [answer, runEnd]);
        expect(prompt).toContain("Take unscoped?");
        expect(prompt).toContain('the run ended done. Last message: "Opened the PR."');
      });
    }

    it("starts a run whose digest has no items with no section", async () => {
      const { prompt, startRun } = await claimDigest(run({ kind: "merge" }), []);
      expect(startRun).toHaveBeenCalledOnce();
      expect(prompt).not.toContain("Earlier on this watch");
    });

    it("logs one line at a failed read, and starts the run with no section", async () => {
      const claimed = run({ kind: "merge" });
      const { prompt, startRun, lines } = await claimDigest(claimed, new Error("api down"));
      expect(startRun).toHaveBeenCalledOnce();
      expect(prompt).not.toContain("Earlier on this watch");
      expect(lines.filter((l) => l.includes("digest"))).toEqual([
        `run ${claimed.id}: the read of the digest of the watch failed: api down. The run starts with no digest.`,
      ]);
    });

    it("keeps a stop by the user during the read as a stop: no failed line, no turn, no fail write", async () => {
      const claimed = run({ kind: "merge" });
      const { client, startRun, lines } = await claimDigest(claimed, new ApiRequestError(409, { error: RUN_IS_STOPPED }));
      expect(startRun).not.toHaveBeenCalled();
      expect(lines.filter((l) => l.includes("digest"))).toEqual([]);
      expect(lines).toContain(`run ${claimed.id}: the user stopped the run before its turn. The runner starts no turn.`);
      expect(client.runs.update).not.toHaveBeenCalledWith(claimed.id, expect.objectContaining({ status: "failed" }));
    });
  });
});

// The check of the queue ends at the stop of the runner also while the signal of the claim stays live.
describe("a stop of the runner during the check of the queue", () => {
  it("ends the check that waits for a read, and writes no hold and logs no hold line", async () => {
    let stop = false;
    let reads = 0;
    // The read of the check answers only at an abort of its signal.
    const check = (signal: AbortSignal) => () => {
      reads++;
      return new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    };
    const { claim, client, lines } = claimOf({ check, runnerStopped: () => stop });
    client.runs.listReadable.mockResolvedValue({ runs: [run({ kind: "dev", status: "queued", claimedAt: null })], unreadable: [] });
    let done = false;
    const claimed = claim.claim(new AbortController().signal).then(() => (done = true));
    await vi.waitFor(() => expect(reads).toBe(1));
    stop = true;
    claim.abortSetups();
    await settled();
    expect(done).toBe(true);
    await claimed;
    expect(client.runs.update).not.toHaveBeenCalled();
    expect(lines.filter((l) => l.includes("hold"))).toEqual([]);
    expect(client.runs.claim).not.toHaveBeenCalled();
  });
});
