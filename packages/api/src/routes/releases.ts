import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNotNull, isNull, max, sql } from "drizzle-orm";
import { Hono } from "hono";
import {
  PutPublish,
  type PutRelease,
  type Release,
  type ReleaseListItem,
  ReleaseListQuery,
  type PutTestFailure,
  type ReleasePr,
  type ReleaseTestFailure,
  releaseIs,
  type Team,
} from "@watchtower/contract";
import { type Api, first, type Reader, type Store } from "../db/index.ts";
import { extractions, fields, releases, runs, watches } from "../db/schema.ts";
import { conflict, HttpError, notFound, now, readBody, teamQuery, validate } from "../http.ts";
import { startChecks } from "./checks.ts";
import { ownedByTeam } from "./owner.ts";
import { pendingFiles } from "../store/extractions.ts";
import { isEnded, requireRun } from "../store/runs.ts";

// The API leaves seq out of its responses.
const select = (store: Reader) => store.select(fields(releases)).from(releases);

// A release of the list, with the summary of its run. Each release has its run.
const selectWithSummary = (store: Reader) =>
  store
    .select({ ...fields(releases), summary: runs.summary })
    .from(releases)
    .innerJoin(runs, eq(runs.id, releases.runId));

// The releases of the runs of the team: a release is of the team of its run (docs/team-tokens.md).
const ofTeam = (team: Team) => sql`exists (select 1 from ${runs} where ${runs.id} = ${releases.runId} and ${ownedByTeam(runs, team)})`;

// The issue and the state of the extraction of each failed test file of the rows (WT-1154). issue: null until the
// runner filed it. extraction: null with no extractionId, or when the API has no extraction with the ID.
async function withTestIssues<T extends { testFailures: PutTestFailure[] }>(store: Reader, rows: T[]): Promise<(T & { testFailures: ReleaseTestFailure[] })[]> {
  const ids = rows.flatMap((row) => row.testFailures.flatMap((f) => f.extractionId ?? []));
  const found = ids.length
    ? await store.select({ id: extractions.id, issue: extractions.issue, status: extractions.status, error: extractions.error }).from(extractions).where(inArray(extractions.id, ids))
    : [];
  const filing = await pendingFiles(store, ids);
  const byId = new Map(found.map((e) => [e.id, e]));
  return rows.map((row) => ({
    ...row,
    testFailures: row.testFailures.map((f) => {
      const e = f.extractionId ? byId.get(f.extractionId) : undefined;
      // As toExtractions: a linked extraction is filed, also before the runner acks its wakeup.
      const extraction = e ? { status: e.status, filing: e.status === "unfiled" && filing.has(e.id), error: e.error } : null;
      return { ...f, issue: e?.issue ?? null, extraction };
    }),
  }));
}

// One row with the issues of its failed test files.
const withIssuesOf = async <T extends { testFailures: PutTestFailure[] }>(store: Reader, row: T) => (await withTestIssues(store, [row]))[0]!;

// Throws 400 when an extractionId of the failed test files is not an extraction of the run: the release row names only
// the extractions that the supervisor recorded on the ops run.
async function requireRunExtractions(store: Reader, runId: string, failures: PutTestFailure[]) {
  const ids = [...new Set(failures.flatMap((f) => f.extractionId ?? []))];
  if (!ids.length) return;
  const found = await store.select({ id: extractions.id }).from(extractions).where(and(inArray(extractions.id, ids), eq(extractions.runId, runId)));
  const known = new Set(found.map((e) => e.id));
  const unknown = ids.filter((id) => !known.has(id));
  if (unknown.length) {
    throw new HttpError(400, { error: "validation failed", issues: [{ path: "testFailures", message: `no extraction of the run: ${unknown.join(", ")}` }] });
  }
}

async function requireRelease(store: Reader, id: string): Promise<Release> {
  const row = await first(select(store).where(eq(releases.id, id)).limit(1));
  if (!row) throw notFound("release");
  return withIssuesOf(store, row);
}

// The release of a new release ops run (ADR 0023). prevSha: the sha of the newest done release, null for the first
// release.
export async function addRelease(tx: Store, runId: string, startedAt: string): Promise<void> {
  const prev = await first(
    tx
      .select({ sha: releases.sha })
      .from(releases)
      .where(eq(releases.status, "done"))
      .orderBy(desc(releases.startedAt), desc(releases.seq))
      .limit(1),
  );
  await tx.insert(releases).values({
    id: randomUUID(),
    runId,
    status: "running",
    sha: null,
    prevSha: prev?.sha ?? null,
    failedStep: null,
    prs: [],
    commits: [],
    prsError: null,
    startedAt,
    finishedAt: null,
  });
}

// The issue of each PR: that of the newest watch with the PR URL. Null when no watch has it.
async function withIssues(store: Reader, prs: Omit<ReleasePr, "issue">[]): Promise<ReleasePr[]> {
  if (prs.length === 0) return [];
  const rows = await store
    .select({ prUrl: watches.prUrl, issue: watches.issue })
    .from(watches)
    .where(
      inArray(
        watches.prUrl,
        prs.map((pr) => pr.url),
      ),
    )
    .orderBy(desc(watches.createdAt), desc(watches.seq));
  return prs.map((pr) => ({ ...pr, issue: rows.find((row) => row.prUrl === pr.url)?.issue ?? null }));
}

export function releaseRoutes(db: Api) {
  return new Hono()
    // Newest first. With unpublished=1: the done releases with no publishedAt, oldest first (ADR 0026). With team: only
    // the releases of the runs of the team.
    .get("/", async (c) => {
      const { unpublished, team } = validate(ReleaseListQuery, teamQuery(c));
      const byTeam = team ? ofTeam(team) : undefined;
      const rows = unpublished
        ? await withTestIssues(db, await select(db)
            .where(and(eq(releases.status, "done"), isNotNull(releases.number), isNull(releases.publishedAt), byTeam))
            .orderBy(asc(releases.number)))
        : await withTestIssues(db, await selectWithSummary(db).where(byTeam).orderBy(desc(releases.startedAt), desc(releases.seq)));
      return c.json(rows satisfies Release[] | ReleaseListItem[]);
    })
    .get("/:id", async (c) => c.json((await requireRelease(db, c.req.param("id"))) satisfies Release))
    // The publish check of the runner reports each step of the publish of a done release (ADR 0026).
    .put("/:id/publish", async (c) => {
      const input = await readBody(c, PutPublish);
      const release = await db.write((tx) => publishRelease(tx, c.req.param("id"), input));
      return c.json(release satisfies Release);
    });
}

// True when the release is published with the body of the PUT: done, no error, the same tag and githubUrl, and each
// key of commentedIssues in the stored list.
function isSamePublish(release: Release, input: PutPublish): boolean {
  return (
    release.publishedAt !== null &&
    input.done &&
    input.error === null &&
    input.tag === release.tag &&
    input.githubUrl === release.githubUrl &&
    input.commentedIssues.every((key) => release.commentedIssues.includes(key))
  );
}

// PUT /releases/:id/publish (ADR 0026). A retry with the body of the stored publish gets the stored release, as
// finishRelease (ADR 0023). Else 409 when the release is not done or is already published.
async function publishRelease(tx: Store, id: string, input: PutPublish): Promise<Release> {
  const release = await requireRelease(tx, id);
  if (release.status !== "done") throw conflict(releaseIs(release.status));
  if (isSamePublish(release, input)) return release;
  if (release.publishedAt !== null) throw conflict(releaseIs("published"));
  // The tag and the GitHub URL have the number of the release.
  const tag = `release-${release.number}`;
  const otherTag = input.tag !== null && input.tag !== tag;
  if (otherTag || (input.githubUrl !== null && !input.githubUrl.endsWith(`/releases/tag/${tag}`))) {
    throw conflict(`the tag of the release is ${tag}`);
  }
  const [row] = await tx
    .update(releases)
    .set({
      // A null tag or githubUrl keeps the stored value.
      tag: input.tag ?? release.tag,
      githubUrl: input.githubUrl ?? release.githubUrl,
      // The union of the old and the new keys, in the order of the first report.
      commentedIssues: [...new Set([...release.commentedIssues, ...input.commentedIssues])],
      publishedAt: input.done ? now() : null,
      publishError: input.done ? null : input.error,
    })
    .where(and(eq(releases.id, release.id), eq(releases.status, "done"), isNull(releases.publishedAt)))
    .returning(fields(releases));
  // The WHERE is a second protection.
  if (!row) throw conflict(releaseIs("published"));
  return withIssuesOf(tx, row);
}

// The number of the next done release: the highest number + 1, 1 for the first (ADR 0026).
async function nextNumber(tx: Store): Promise<number> {
  const row = await first(tx.select({ highest: max(releases.number) }).from(releases));
  return (row?.highest ?? 0) + 1;
}

// The end of a release ops run with no PUT /runs/:id/release: its running release becomes failed, with no sha
// and no failed step. A release that is done or failed stays as it is.
export async function failRunningRelease(tx: Store, runId: string, at: string): Promise<void> {
  await tx
    .update(releases)
    .set({ status: "failed", sha: null, failedStep: null, finishedAt: at })
    .where(and(eq(releases.runId, runId), eq(releases.status, "running")));
}

// True when the release ended with the body of the PUT: the same status, sha, failedStep, prsError, PRs, commits and
// failed test files with their notRun, in the same order. A body with no commits or no testFailures has none.
function isSameEnd(release: Release, input: PutRelease): boolean {
  const commits = input.commits ?? [];
  const failures = input.testFailures ?? [];
  return (
    release.status === input.status &&
    release.sha === input.sha &&
    release.failedStep === input.failedStep &&
    release.prsError === (input.prsError ?? null) &&
    release.prs.length === input.prs.length &&
    release.prs.every((pr, i) => {
      const other = input.prs[i]!;
      return pr.number === other.number && pr.title === other.title && pr.url === other.url;
    }) &&
    release.commits.length === commits.length &&
    release.commits.every((commit, i) => {
      const other = commits[i]!;
      return commit.sha === other.sha && commit.subject === other.subject && commit.url === other.url;
    }) &&
    release.testFailures.length === failures.length &&
    release.testFailures.every((f, i) => {
      const other = failures[i]!;
      return f.package === other.package && f.file === other.file && f.extractionId === other.extractionId && f.notRun === other.notRun;
    })
  );
}

// PUT /runs/:id/release: the supervisor reports the end of the release of the run, once (ADR 0023). 404 when the
// run is not a release ops run. A retry with the body of the stored end gets the stored release, also after the
// run ended. Else 409 when the run is done or failed, and when the release already ended done or failed. 400 when an
// extractionId of testFailures is not an extraction of the run. A late PUT
// on an ended run does not change its release, so the prevSha of the next release stays.
// A done release is live: it starts the check run of the waiting checks whose PR it brings, or whose PR merged
// before it started, in the same write (ADR 0024). A retry starts no check again.
export async function finishRelease(tx: Store, runId: string, input: PutRelease): Promise<Release> {
  const run = await requireRun(tx, runId);
  const isRelease = run.kind === "ops" && run.opsAction === "release";
  const stored = isRelease ? await first(select(tx).where(eq(releases.runId, run.id)).limit(1)) : undefined;
  if (!stored) throw notFound("release of the run");
  const release = await withIssuesOf(tx, stored);
  if (release.status !== "running" && isSameEnd(release, input)) return release;
  if (isEnded(run.status)) throw conflict(`the run is ${run.status}`);
  if (release.status !== "running") throw conflict(releaseIs(release.status));
  await requireRunExtractions(tx, run.id, input.testFailures ?? []);
  // One ops run at a time, so two releases do not become done at the same time. The unique index is a second
  // protection.
  const number = input.status === "done" ? await nextNumber(tx) : null;
  const [row] = await tx
    .update(releases)
    .set({ ...input, prs: await withIssues(tx, input.prs), finishedAt: now(), number })
    .where(and(eq(releases.id, release.id), eq(releases.status, "running")))
    .returning(fields(releases));
  // The WHERE is a second protection.
  if (!row) throw conflict(releaseIs("not running"));
  const ended = await withIssuesOf(tx, row);
  if (ended.status === "done") await startChecks(tx, ended);
  return ended;
}
