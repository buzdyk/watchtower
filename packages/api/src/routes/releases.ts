import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray } from "drizzle-orm";
import { Hono } from "hono";
import { type PutRelease, type Release, type ReleasePr, releaseIs } from "@watchtower/contract";
import { type Api, first, type Reader, type Store } from "../db/index.ts";
import { fields, releases, watches } from "../db/schema.ts";
import { conflict, notFound, now } from "../http.ts";
import { startChecks } from "./checks.ts";
import { isEnded, requireRun } from "./runs.ts";

// The API leaves seq out of its responses.
const select = (store: Reader) => store.select(fields(releases)).from(releases);

async function requireRelease(store: Reader, id: string): Promise<Release> {
  const row = await first(select(store).where(eq(releases.id, id)).limit(1));
  if (!row) throw notFound("release");
  return row;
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
    // Newest first.
    .get("/", async (c) => {
      const rows = await select(db).orderBy(desc(releases.startedAt), desc(releases.seq));
      return c.json(rows satisfies Release[]);
    })
    .get("/:id", async (c) => c.json((await requireRelease(db, c.req.param("id"))) satisfies Release));
}

// The end of a release ops run with no PUT /runs/:id/release: its running release becomes failed, with no sha
// and no failed step. A release that is done or failed stays as it is.
export async function failRunningRelease(tx: Store, runId: string, at: string): Promise<void> {
  await tx
    .update(releases)
    .set({ status: "failed", sha: null, failedStep: null, finishedAt: at })
    .where(and(eq(releases.runId, runId), eq(releases.status, "running")));
}

// True when the release ended with the body of the PUT: the same status, sha, failedStep and PRs, in the same order.
function isSameEnd(release: Release, input: PutRelease): boolean {
  return (
    release.status === input.status &&
    release.sha === input.sha &&
    release.failedStep === input.failedStep &&
    release.prs.length === input.prs.length &&
    release.prs.every((pr, i) => {
      const other = input.prs[i]!;
      return pr.number === other.number && pr.title === other.title && pr.url === other.url;
    })
  );
}

// PUT /runs/:id/release: the supervisor reports the end of the release of the run, once (ADR 0023). 404 when the
// run is not a release ops run. A retry with the body of the stored end gets the stored release, also after the
// run ended. Else 409 when the run is done or failed, and when the release already ended done or failed. A late PUT
// on an ended run does not change its release, so the prevSha of the next release stays.
// A done release is live: it starts the check run of the waiting checks whose PR it brings, or whose PR merged
// before it started, in the same write (ADR 0024). A retry starts no check again.
export async function finishRelease(tx: Store, runId: string, input: PutRelease): Promise<Release> {
  const run = await requireRun(tx, runId);
  const isRelease = run.kind === "ops" && run.opsAction === "release";
  const release = isRelease ? await first(select(tx).where(eq(releases.runId, run.id)).limit(1)) : undefined;
  if (!release) throw notFound("release of the run");
  if (release.status !== "running" && isSameEnd(release, input)) return release;
  if (isEnded(run.status)) throw conflict(`the run is ${run.status}`);
  if (release.status !== "running") throw conflict(releaseIs(release.status));
  const [row] = await tx
    .update(releases)
    .set({ ...input, prs: await withIssues(tx, input.prs), finishedAt: now() })
    .where(and(eq(releases.id, release.id), eq(releases.status, "running")))
    .returning(fields(releases));
  // The WHERE is a second protection.
  if (!row) throw conflict(releaseIs("not running"));
  if (row.status === "done") await startChecks(tx, row);
  return row;
}
