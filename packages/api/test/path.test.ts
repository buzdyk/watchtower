import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { ApiRequestError, type RunStatus } from "@watchtower/contract";
import { runs, runTurns, watches } from "../src/db/schema.ts";
import { runSpans } from "../src/routes/path.ts";
import { agentRun, issueInput, setup } from "./helpers.ts";

// The Path of a watch (GET /watches/:id/path): one test for each row of the Contract table of WT-1051.
describe("GET /watches/:id/path", () => {
  const from = "2026-10-10T00:00:00.000Z";
  const t = (h: number, m = 0) => new Date(Date.parse(from) + h * 3_600_000 + m * 60_000).toISOString();
  const pr = "https://github.com/buzdyk/watchtower/pull/9";
  const other = "https://github.com/buzdyk/watchtower/pull/10";

  async function withWatch() {
    const s = await setup();
    const run = await agentRun(s.client, "WT-1");
    const watchId = run.watchId!;
    await s.db.update(watches).set({ createdAt: from }).where(eq(watches.id, watchId));
    return { ...s, run, watchId };
  }

  it("gives the status spans of the issue that end after the createdAt of the watch", async () => {
    const { client, watchId } = await withWatch();
    await client.issues.upsert([
      issueInput({
        key: "WT-1",
        status: "In Progress",
        statusSpans: [
          { status: "Backlog", startedAt: t(-48), endedAt: t(-24) },
          { status: "Todo", startedAt: t(-24), endedAt: t(1) },
          { status: null, startedAt: t(1), endedAt: t(2) },
          { status: "In Progress", startedAt: t(2), endedAt: null },
        ],
      }),
    ]);
    const path = await client.watches.path(watchId);
    expect(path.from).toBe(from);
    expect(path.to).toBeNull();
    expect(path.issue).toEqual({
      key: "WT-1",
      spans: [
        { state: "Todo", startedAt: t(-24), endedAt: t(1) },
        { state: "Unknown", startedAt: t(1), endedAt: t(2) },
        { state: "In Progress", startedAt: t(2), endedAt: null },
      ],
    });
  });

  it("gives a done watch no issue span that starts at or after its doneAt", async () => {
    const { client, db, watchId } = await withWatch();
    await client.issues.upsert([
      issueInput({
        key: "WT-1",
        status: "Done",
        statusSpans: [
          { status: "In Progress", startedAt: t(1), endedAt: t(5) },
          { status: "In Review", startedAt: t(5), endedAt: t(9) },
          { status: "Done", startedAt: t(9), endedAt: t(12) },
          { status: "Todo", startedAt: t(12), endedAt: null },
        ],
      }),
    ]);
    await db.update(watches).set({ doneAt: t(9) }).where(eq(watches.id, watchId));
    expect((await client.watches.path(watchId)).issue!.spans).toEqual([
      { state: "In Progress", startedAt: t(1), endedAt: t(5) },
      { state: "In Review", startedAt: t(5), endedAt: t(9) },
    ]);
  });

  it("gives an issue whose spans the sync did not read null spans, and an issue with no spans in the time of the watch none", async () => {
    const { client, db, watchId } = await withWatch();
    expect((await client.watches.path(watchId)).issue).toEqual({ key: "WT-1", spans: null });
    // A watch of an issue with no row.
    await db.update(watches).set({ issue: "WT-404" }).where(eq(watches.id, watchId));
    expect((await client.watches.path(watchId)).issue).toEqual({ key: "WT-404", spans: null });
    await db.update(watches).set({ issue: "WT-1" }).where(eq(watches.id, watchId));
    await client.issues.upsert([issueInput({ key: "WT-1", statusSpans: [{ status: "Todo", startedAt: t(-48), endedAt: t(-24) }] })]);
    expect((await client.watches.path(watchId)).issue).toEqual({ key: "WT-1", spans: [] });
  });

  it("gives a watch with no issue a null issue", async () => {
    const { client, db } = await setup();
    await db.insert(watches).values({ id: "ops-watch", issue: null, team: "WT", createdAt: from });
    expect(await client.watches.path("ops-watch")).toEqual({ from, to: null, issue: null, prs: [], runs: [] });
  });

  it("gives a merged PR PrOpen from openedAt to mergedAt, then PrMerged with no end", async () => {
    const { client, watchId } = await withWatch();
    await client.watches.setPr(watchId, { prUrl: pr, openedAt: t(1) });
    await client.watches.merged(watchId, { prUrl: pr, mergedAt: t(3) });
    expect((await client.watches.path(watchId)).prs).toEqual([
      {
        url: pr,
        spans: [
          { state: "PrOpen", startedAt: t(1), endedAt: t(3) },
          { state: "PrMerged", startedAt: t(3), endedAt: null },
        ],
      },
    ]);
  });

  it("gives a PR closed with no merge PrOpen to closedAt, then PrClosed, and a later PR a new PrOpen", async () => {
    const { client, watchId } = await withWatch();
    await client.watches.setPr(watchId, { prUrl: pr, openedAt: t(1) });
    await client.watches.prState(watchId, { prUrl: pr, state: "closed", at: t(2) });
    await client.watches.setPr(watchId, { prUrl: other, openedAt: t(4) });
    expect((await client.watches.path(watchId)).prs).toEqual([
      {
        url: pr,
        spans: [
          { state: "PrOpen", startedAt: t(1), endedAt: t(2) },
          { state: "PrClosed", startedAt: t(2), endedAt: null },
        ],
      },
      { url: other, spans: [{ state: "PrOpen", startedAt: t(4), endedAt: null }] },
    ]);
    // The log keeps only the last close: a PR that opens again is in PrOpen from its openedAt.
    await client.watches.prState(watchId, { prUrl: other, state: "closed", at: t(5) });
    await client.watches.prState(watchId, { prUrl: other, state: "open", at: t(6) });
    expect((await client.watches.path(watchId)).prs[1]!.spans).toEqual([{ state: "PrOpen", startedAt: t(4), endedAt: null }]);
  });

  // The web app sets a PR with openedAt now, and the runner writes the close or the merge time of GitHub, which can be
  // earlier.
  it("gives a PR that closed or merged before its openedAt one span of its end state from its openedAt", async () => {
    for (const end of ["closed", "merged"] as const) {
      const { client, watchId } = await withWatch();
      await client.watches.setPr(watchId, { prUrl: pr });
      const dayAgo = new Date(Date.now() - 86_400_000).toISOString();
      if (end === "closed") await client.watches.prState(watchId, { prUrl: pr, state: "closed", at: dayAgo });
      else await client.watches.merged(watchId, { prUrl: pr, mergedAt: dayAgo });
      const { prs } = await client.watches.path(watchId);
      const spans = prs.flatMap((p) => p.spans);
      for (const span of spans) if (span.endedAt !== null) expect(Date.parse(span.endedAt), end).toBeGreaterThanOrEqual(Date.parse(span.startedAt));
      expect(spans.map((s) => s.state), end).toEqual([end === "closed" ? "PrClosed" : "PrMerged"]);
      expect(Date.parse(spans[0]!.startedAt), end).toBeGreaterThan(Date.parse(dayAgo));
    }
  });

  it("gives a replaced PR with no seen close an Unknown end at the openedAt of the next PR", async () => {
    const { client, watchId } = await withWatch();
    await client.watches.setPr(watchId, { prUrl: pr, openedAt: t(1) });
    await client.watches.setPr(watchId, { prUrl: other, openedAt: t(4) });
    expect((await client.watches.path(watchId)).prs).toEqual([
      {
        url: pr,
        spans: [
          { state: "PrOpen", startedAt: t(1), endedAt: t(4) },
          { state: "Unknown", startedAt: t(4), endedAt: null },
        ],
      },
      { url: other, spans: [{ state: "PrOpen", startedAt: t(4), endedAt: null }] },
    ]);
  });

  it("gives a replaced PR with no seen close and no later PR in the log an Unknown state from its openedAt", async () => {
    const { client, watchId } = await withWatch();
    // Back to an earlier PR: its row keeps its openedAt, so the replaced PR is last in the log.
    await client.watches.setPr(watchId, { prUrl: pr, openedAt: t(1) });
    await client.watches.setPr(watchId, { prUrl: other, openedAt: t(4) });
    await client.watches.setPr(watchId, { prUrl: pr, openedAt: t(6) });
    expect((await client.watches.path(watchId)).prs).toEqual([
      { url: pr, spans: [{ state: "PrOpen", startedAt: t(1), endedAt: null }] },
      { url: other, spans: [{ state: "Unknown", startedAt: t(4), endedAt: null }] },
    ]);
  });

  it("gives a PR replaced by a PR with an earlier openedAt an Unknown state from its openedAt", async () => {
    const { client, watchId } = await withWatch();
    await client.watches.setPr(watchId, { prUrl: other, openedAt: t(4) });
    await client.watches.setPr(watchId, { prUrl: pr, openedAt: t(1) });
    expect((await client.watches.path(watchId)).prs).toEqual([
      { url: pr, spans: [{ state: "PrOpen", startedAt: t(1), endedAt: null }] },
      { url: other, spans: [{ state: "Unknown", startedAt: t(4), endedAt: null }] },
    ]);
  });

  it("gives each turn Queued, Running and its end status to the queuedAt of the next turn, open after the last", async () => {
    const { client, db, run, watchId } = await withWatch();
    await db.delete(runTurns).where(eq(runTurns.runId, run.id));
    await db.insert(runTurns).values([
      { runId: run.id, n: 1, queuedAt: t(0), startedAt: t(0, 1), endedAt: t(1), endStatus: "waiting" },
      { runId: run.id, n: 2, queuedAt: t(2), startedAt: t(2, 1), endedAt: t(3), endStatus: "done" },
    ]);
    await db.update(runs).set({ status: "done", statusAt: t(3) }).where(eq(runs.id, run.id));
    expect((await client.watches.path(watchId)).runs).toEqual([
      {
        id: run.id,
        kind: run.kind,
        partial: false,
        spans: [
          { state: "Queued", startedAt: t(0), endedAt: t(0, 1) },
          { state: "Running", startedAt: t(0, 1), endedAt: t(1) },
          { state: "Waiting", startedAt: t(1), endedAt: t(2) },
          { state: "Queued", startedAt: t(2), endedAt: t(2, 1) },
          { state: "Running", startedAt: t(2, 1), endedAt: t(3) },
          { state: "Done", startedAt: t(3), endedAt: null },
        ],
      },
    ]);
  });

  it("gives a running turn an open Running span, and a run that left the end status of its last turn its current status", async () => {
    const { client, db, run, watchId } = await withWatch();
    await db.delete(runTurns).where(eq(runTurns.runId, run.id));
    await db.insert(runTurns).values({ runId: run.id, n: 1, queuedAt: t(0), startedAt: t(1), endedAt: null, endStatus: null });
    await db.update(runs).set({ status: "running", statusAt: t(1) }).where(eq(runs.id, run.id));
    expect((await client.watches.path(watchId)).runs[0]!.spans).toEqual([
      { state: "Queued", startedAt: t(0), endedAt: t(1) },
      { state: "Running", startedAt: t(1), endedAt: null },
    ]);
    // A stop of the waiting run: the turn ended waiting, and the run failed later with no turn.
    await db.update(runTurns).set({ endedAt: t(2), endStatus: "waiting" }).where(eq(runTurns.runId, run.id));
    await db.update(runs).set({ status: "failed", statusAt: t(4) }).where(eq(runs.id, run.id));
    expect((await client.watches.path(watchId)).runs[0]!.spans).toEqual([
      { state: "Queued", startedAt: t(0), endedAt: t(1) },
      { state: "Running", startedAt: t(1), endedAt: t(2) },
      { state: "Waiting", startedAt: t(2), endedAt: t(4) },
      { state: "Failed", startedAt: t(4), endedAt: null },
    ]);
  });

  it("gives a claimed run with no turns one span of its current status from its statusAt, and partial", async () => {
    const { client, db, run, watchId } = await withWatch();
    await db.delete(runTurns).where(eq(runTurns.runId, run.id));
    await db.update(runs).set({ status: "done", statusAt: t(5), claimedAt: t(4) }).where(eq(runs.id, run.id));
    expect((await client.watches.path(watchId)).runs).toEqual([
      { id: run.id, kind: run.kind, partial: true, spans: [{ state: "Done", startedAt: t(5), endedAt: null }] },
    ]);
  });

  it("gives a queued run that no runner claimed Queued from its createdAt, not partial", async () => {
    const s = await setup();
    const { watch, run } = await s.client.watches.create({ issue: "WT-1" }, { team: "WT" });
    expect((await s.client.watches.path(watch.id)).runs).toEqual([
      { id: run.id, kind: run.kind, partial: false, spans: [{ state: "Queued", startedAt: run.createdAt, endedAt: null }] },
    ]);
  });

  it("gives a run canceled before a claim Queued from its createdAt to its statusAt, then Failed, not partial", async () => {
    const s = await setup();
    const { watch, run } = await s.client.watches.create({ issue: "WT-1" }, { team: "WT" });
    const canceled = await s.client.runs.cancel(run.id);
    expect((await s.client.watches.path(watch.id)).runs).toEqual([
      {
        id: run.id,
        kind: run.kind,
        partial: false,
        spans: [
          { state: "Queued", startedAt: run.createdAt, endedAt: canceled.statusAt },
          { state: "Failed", startedAt: canceled.statusAt, endedAt: null },
        ],
      },
    ]);
  });

  it("gives the runs in the order of createdAt, and to the doneAt of the watch", async () => {
    const { client, db, run, watchId } = await withWatch();
    await client.runs.update(run.id, { status: "done" });
    // An older run with a later seq: the order is that of createdAt.
    await db.insert(runs).values({ id: "older", watchId, kind: "scoping", status: "done", createdAt: t(-1), updatedAt: t(-1), statusAt: t(-1) });
    await db.update(watches).set({ doneAt: t(9) }).where(eq(watches.id, watchId));
    const path = await client.watches.path(watchId);
    expect(path.to).toBe(t(9));
    expect(path.runs.map((r) => r.id)).toEqual(["older", run.id]);
  });

  it("gives 404 for an unknown watch", async () => {
    const { client } = await setup();
    const error = await client.watches.path("nope").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiRequestError);
    expect((error as ApiRequestError).status).toBe(404);
  });
});

// The spans of a run from its turns, with no store.
describe("runSpans", () => {
  const t = (h: number) => new Date(Date.parse("2026-10-10T00:00:00.000Z") + h * 3_600_000).toISOString();
  const row = (status: RunStatus, statusAt: string) => ({ status, createdAt: t(0), statusAt, claimedAt: t(0) });

  it("keeps one open Waiting span for a waiting run with a statusAt after the end of its waiting turn", () => {
    const turns = [{ queuedAt: t(0), startedAt: t(1), endedAt: t(2), endStatus: "waiting" as const }];
    expect(runSpans(row("waiting", t(3)), turns).spans).toEqual([
      { state: "Queued", startedAt: t(0), endedAt: t(1) },
      { state: "Running", startedAt: t(1), endedAt: t(2) },
      { state: "Waiting", startedAt: t(2), endedAt: null },
    ]);
  });

  it("keeps an open Running span, and no Failed span, for a failed run with a statusAt before the start of its open turn", () => {
    const turns = [{ queuedAt: t(1), startedAt: t(2), endedAt: null, endStatus: null }];
    expect(runSpans(row("failed", t(1)), turns).spans).toEqual([
      { state: "Queued", startedAt: t(1), endedAt: t(2) },
      { state: "Running", startedAt: t(2), endedAt: null },
    ]);
  });
});
