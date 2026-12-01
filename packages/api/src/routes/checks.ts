import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, isNotNull, or } from "drizzle-orm";
import { Hono } from "hono";
import {
  type Check,
  type DropReason,
  RecordCheck,
  RecordCheckResult,
  type Release,
  type Team,
  TeamFilter,
  type WaitingChecks,
  type Watch,
} from "@watchtower/contract";
import { type Api, first, type Reader, type Store } from "../db/index.ts";
import { asks, checks, extractions, fields, releases, type Row, runs, watchFields, watches } from "../db/schema.ts";
import { conflict, notFound, now, readBody, teamQuery, validate } from "../http.ts";
import { requireRowTeam, requireRunTeam } from "../row-team.ts";
import { hasRunnerReport } from "./runner.ts";
import { requireRun } from "../store/runs.ts";
import { requireNotDone, requireWatch } from "../store/watches.ts";
import { requireWatchRun } from "./owner.ts";

type CheckRow = Row<typeof checks>;

const toCheck = ({ toolCallId: _t, ...row }: CheckRow): Check => row;

// The kinds of run of a watch that record no check (ADR 0024): an ops run has its own tools, and a check run gives
// results.
const NO_CHECK: ReadonlySet<string> = new Set(["ops", "check"]);

async function requireCheck(store: Reader, id: string): Promise<CheckRow> {
  const row = await first(store.select(fields(checks)).from(checks).where(eq(checks.id, id)).limit(1));
  if (!row) throw notFound("check");
  return row;
}

// The checks that the runs of the watch recorded, and the checks of the check runs of the watch. Oldest first.
export async function listChecks(store: Reader, watchId: string): Promise<Check[]> {
  const ofWatch = store.select({ id: runs.id }).from(runs).where(eq(runs.watchId, watchId));
  const rows = await store
    .select(fields(checks))
    .from(checks)
    .where(or(eq(checks.watchId, watchId), inArray(checks.checkRunId, ofWatch)))
    .orderBy(asc(checks.createdAt), asc(checks.seq));
  return rows.map(toCheck);
}

// The owner/repo of a GitHub PR URL in lower case, and its number. Undefined for a URL that is not a PR.
function prOf(url: string): { repo: string; number: string } | undefined {
  const m = /^https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)/.exec(url);
  return m ? { repo: m[1]!.toLowerCase(), number: m[2]! } : undefined;
}

// True when the two URLs name the same PR in the same repo. samePr compares only the number: a release of Watch
// Tower must not start the check of a PR of another repo with the same number.
export function samePrOfRepo(a: string, b: string): boolean {
  const x = prOf(a);
  const y = prOf(b);
  return x !== undefined && y !== undefined && x.repo === y.repo && x.number === y.number;
}

// A live release (ADR 0024): a waiting check becomes running when the watch has a PR in the repo of the release, and
// the release brings the PR, or the PR merged before the release started. A stacked PR merges into the branch of
// its base PR, so no release lists it. A release with no PRs has no repo, so it starts no check: a merged check waits
// for the next release with a PR. Only the checks of the watches of the team of the release (ADR 0033). One new watch
// of the team without an issue gets one queued check run for them. No match: no watch and no run.
export async function startChecks(tx: Store, release: Release): Promise<void> {
  if (release.prs.length === 0) return;
  const repos = new Set(release.prs.map((pr) => prOf(pr.url)?.repo).filter((r) => r !== undefined));
  const started = Date.parse(release.startedAt);
  const waiting = await tx
    .select({ id: checks.id, prUrl: watches.prUrl, prMergedAt: watches.prMergedAt })
    .from(checks)
    .innerJoin(watches, eq(watches.id, checks.watchId))
    .where(and(eq(checks.status, "waiting"), isNotNull(watches.prUrl), eq(watches.team, release.team)));
  const brings = ({ prUrl, prMergedAt }: { prUrl: string | null; prMergedAt: string | null }) =>
    release.prs.some((pr) => samePrOfRepo(pr.url, prUrl!)) ||
    (prMergedAt !== null && Date.parse(prMergedAt) <= started && repos.has(prOf(prUrl!)?.repo ?? ""));
  const ids = waiting.filter(brings).map((c) => c.id);
  if (ids.length === 0) return;
  const at = now();
  const [watch] = await tx.insert(watches).values({ id: randomUUID(), issue: null, team: release.team, createdAt: at, startedBy: "watchtower" }).returning(watchFields);
  const [run] = await tx
    .insert(runs)
    .values({ id: randomUUID(), watchId: watch!.id, issue: null, kind: "check", prompt: "", status: "queued", createdAt: at, updatedAt: at, statusAt: at })
    .returning(fields(runs));
  await tx
    .update(checks)
    .set({ status: "running", releaseId: release.id, checkRunId: run!.id })
    .where(and(inArray(checks.id, ids), eq(checks.status, "waiting")));
}

// Why a check is dropped, in its resultBody.
const DROPPED: Record<DropReason | "no-pr", string> = {
  "no-pr": "The watch closed with no PR, so no release brings it.",
  closed: "The PR of the watch closed without a merge, so no release brings it.",
  "other-repo": "The PR of the watch is in another repo than the repo of the runner of its team. Only a release of that repo runs the check.",
};

// Drops each waiting check of the watch, with the reason in its resultBody. Returns the checks that became dropped.
async function drop(tx: Store, watchId: string, reason: DropReason | "no-pr"): Promise<Check[]> {
  const rows = await tx
    .update(checks)
    .set({ status: "dropped", resultBody: DROPPED[reason], doneAt: now() })
    .where(and(eq(checks.watchId, watchId), eq(checks.status, "waiting")))
    .returning({ ...fields(checks), seq: checks.seq });
  return rows.sort((a, b) => a.seq - b.seq).map(({ seq: _, ...row }) => toCheck(row));
}

// The watch closed with no PR: no release can bring a PR, so each waiting check is dropped. A watch with a PR keeps
// its waiting checks also when no merge is known: the merged-PR poll of the runner reads the PR of a done watch with
// waiting checks. The release that brings the PR starts them.
export async function dropChecks(tx: Store, watch: Pick<Watch, "id" | "prUrl">): Promise<void> {
  if (watch.prUrl) return;
  await drop(tx, watch.id, "no-pr");
}

// The runner drops the waiting checks of the watch (ADR 0024). other-repo: the PR is in another repo than the repo of
// the runner of its team.
// closed: the PR of a done watch closed without a merge. An open watch keeps them, because the user can reopen the PR.
// When prUrl is not the PR of the watch, the watch got a new PR after the runner read the list: nothing changes.
// samePrOfRepo, not samePr: a new PR in another repo with the same number keeps its checks. A new URL of the same PR
// after a rename also changes nothing, and the next poll sends the new URL.
export async function dropChecksOfPr(tx: Store, watch: Watch, prUrl: string, reason: DropReason): Promise<Check[]> {
  if (!watch.prUrl || !samePrOfRepo(watch.prUrl, prUrl)) return [];
  if (reason === "closed" && !watch.doneAt) return [];
  return drop(tx, watch.id, reason);
}

// One item for each watch with a PR and at least one waiting check, oldest watch first. A watch with no PR is not
// in the list: Mark done drops its checks. With team: only the watches of the team.
export async function waitingChecks(store: Reader, team?: Team): Promise<WaitingChecks[]> {
  return store
    .selectDistinct({ watchId: watches.id, prUrl: watches.prUrl, doneAt: watches.doneAt, prMergedAt: watches.prMergedAt, createdAt: watches.createdAt })
    .from(checks)
    .innerJoin(watches, eq(watches.id, checks.watchId))
    .where(and(eq(checks.status, "waiting"), isNotNull(watches.prUrl), team ? eq(watches.team, team) : undefined))
    .orderBy(asc(watches.createdAt), asc(watches.id))
    .then((rows) => rows.map(({ createdAt: _c, ...row }) => row));
}

// The facts of a check for the user: its PR, the release sha and the check itself.
async function facts(tx: Reader, check: CheckRow): Promise<string> {
  const watch = await requireWatch(tx, check.watchId);
  const release = check.releaseId
    ? await first(tx.select({ sha: releases.sha }).from(releases).where(eq(releases.id, check.releaseId)).limit(1))
    : undefined;
  return [
    `PR: ${watch.prUrl ?? "none"}`,
    `Release: ${release?.sha ?? "unknown"}`,
    "",
    "## The check",
    "",
    check.body,
  ].join("\n");
}

// The team of the watch of the check when it has a runner report (ADR 0033), else WT: only the runner of the team of an
// extraction files it.
async function teamOf(tx: Reader, check: CheckRow): Promise<Team> {
  const { team } = await requireWatch(tx, check.watchId);
  return (await hasRunnerReport(tx, team)) ? team : "WT";
}

// An ask on the watch of the check run, for a check that needs the user. page: the url and the label of the page of
// the action, as the check run gave them.
async function addAsk(
  tx: Store,
  check: CheckRow,
  run: { id: string; watchId: string },
  steps: string,
  page: { url?: string; urlLabel?: string } = {},
): Promise<string> {
  const [ask] = await tx
    .insert(asks)
    .values({
      id: randomUUID(),
      watchId: run.watchId,
      runId: run.id,
      title: `Release check: ${check.title}`,
      body: [steps, "", await facts(tx, check)].join("\n"),
      status: "open",
      url: page.url ?? null,
      urlLabel: page.urlLabel ?? null,
      createdAt: now(),
      closedAt: null,
    })
    .returning({ id: asks.id });
  return ask!.id;
}

// The result of the check run for a running check of it. passed: nothing goes to the user. failed: an extraction on
// the watch of the check run. needs-user: an ask there with the steps, and the url and the label of the page of the
// action. A passed or failed result makes no ask, so it stores no url and no label. The same result again gets the
// stored check, and a different second result gets 409.
async function addResult(tx: Store, id: string, input: RecordCheckResult): Promise<Check> {
  const check = await requireCheck(tx, id);
  const run = requireWatchRun(await requireRun(tx, input.runId), "check result");
  if (check.checkRunId !== run.id) throw conflict("the check is not a check of the run");
  // The agent sends a tool call again when the response was lost. The same result gets the stored check.
  if (check.status === input.result && check.resultBody === input.body) return toCheck(check);
  if (check.status !== "running") throw conflict(`the check is already ${check.status}`);
  const set: Partial<CheckRow> = { status: input.result, resultBody: input.body, doneAt: now() };
  if (input.result !== "passed") requireNotDone(await requireWatch(tx, run.watchId));
  if (input.result === "failed") {
    const [extraction] = await tx
      .insert(extractions)
      .values({
        id: randomUUID(),
        watchId: run.watchId,
        runId: run.id,
        title: `Release check failed: ${check.title}`,
        body: [await facts(tx, check), "", "## What the check run saw", "", input.body].join("\n"),
        team: await teamOf(tx, check),
        status: "unfiled",
        issue: null,
        createdAt: now(),
      })
      .returning({ id: extractions.id });
    set.extractionId = extraction!.id;
  }
  if (input.result === "needs-user") set.askId = await addAsk(tx, check, run, input.body, { url: input.url, urlLabel: input.urlLabel });
  const [row] = await tx
    .update(checks)
    .set(set)
    .where(and(eq(checks.id, check.id), eq(checks.status, "running")))
    .returning(fields(checks));
  // The WHERE is a second protection.
  if (!row) throw conflict("the check is not running");
  return toCheck(row);
}

const NO_RESULT =
  "The check run ended and gave no result for this check. Do the check by hand on the live stack, then mark this ask done.";

// The check run ended: each check of it that is still running needs the user, with an ask that says that the run gave
// no result. Run it before the watch of the run closes: a done watch gets no ask.
export async function endChecks(tx: Store, run: { id: string; watchId: string }): Promise<void> {
  const open = await tx
    .select(fields(checks))
    .from(checks)
    .where(and(eq(checks.checkRunId, run.id), eq(checks.status, "running")))
    .orderBy(asc(checks.createdAt), asc(checks.seq));
  for (const check of open) {
    const askId = await addAsk(tx, check, run, NO_RESULT);
    await tx
      .update(checks)
      .set({ status: "needs-user", resultBody: "The check run gave no result.", askId, doneAt: now() })
      .where(eq(checks.id, check.id));
  }
}

export function checkRoutes(db: Api) {
  return new Hono()
    .get("/waiting", async (c) => {
      const { team } = validate(TeamFilter, teamQuery(c));
      return c.json((await waitingChecks(db, team)) satisfies WaitingChecks[]);
    })
    // A waiting check on the watch of the run. The run does not wait for it.
    .post("/", async (c) => {
      const { runId, ...input } = await readBody(c, RecordCheck);
      const { row, repeat } = await db.write(async (tx) => {
        await requireRunTeam(c, tx, runId);
        // The agent sends a tool call again when the response was lost. That call gets the stored row.
        if (input.toolCallId !== undefined) {
          const before = await first(tx.select(fields(checks)).from(checks).where(eq(checks.toolCallId, input.toolCallId)).limit(1));
          if (before) {
            await requireRowTeam(c, tx, "check", before.id);
            return { row: toCheck(before), repeat: true };
          }
        }
        // A chat run leads no PR (ADR 0038).
        const run = requireWatchRun(await requireRun(tx, runId), "check");
        if (run.kind && NO_CHECK.has(run.kind)) throw conflict(`${run.kind === "ops" ? "an" : "a"} ${run.kind} run records no check`);
        requireNotDone(await requireWatch(tx, run.watchId));
        const [inserted] = await tx
          .insert(checks)
          .values({
            id: randomUUID(),
            watchId: run.watchId,
            runId: run.id,
            ...input,
            status: "waiting",
            releaseId: null,
            checkRunId: null,
            resultBody: null,
            extractionId: null,
            askId: null,
            createdAt: now(),
            doneAt: null,
          })
          .returning(fields(checks));
        return { row: toCheck(inserted!), repeat: false };
      });
      return c.json(row satisfies Check, repeat ? 200 : 201);
    })
    .post("/:id/result", async (c) => {
      const input = await readBody(c, RecordCheckResult);
      const row = await db.write((tx) => addResult(tx, c.req.param("id"), input));
      return c.json(row satisfies Check);
    });
}
