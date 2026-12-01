import { z } from "zod";
import { Id, IssueKey, Team, TeamFilter, Timestamp } from "./base.ts";
import { Sha } from "./activity.ts";
import { ExtractionStatus } from "./reviews.ts";
import { SetWatchPr } from "./runs.ts";

// --- Releases ----------------------------------------------------------------

// A PR that a release brings (ADR 0023). issue: the issue of the newest watch with this PR URL. Null when no watch
// has it. The url has the form of the PR URL of a watch, so that the API finds the watch by an exact match.
export const ReleasePr = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  url: SetWatchPr.shape.prUrl,
  issue: IssueKey.nullable(),
});

// A commit on the main line of a release that no PR brought (ADR 0023): a direct commit or a squash commit. The url is
// the commit on the GitHub repo of origin.
export const ReleaseCommit = z.object({
  sha: Sha,
  subject: z.string(),
  url: z.string().url(),
});

// A test file that failed in the test phase of op_resolve of the release (ADR 0041, WT-1154), as the supervisor sends
// it: the supervisor did not stop the release for it, and filed an extraction for the file. package: the package of
// the test command. file: the path in the repo, null when the output of the command names no test file. extractionId:
// null when the supervisor cannot record the extraction. notRun: the test command of the package did not run, as the
// phase had too little time left before the type check, so file is null. None for a failed test.
export const PutTestFailure = z.object({
  package: z.string().min(1),
  file: z.string().min(1).nullable(),
  extractionId: Id.nullable(),
  notRun: z.literal(true).optional(),
});

// The API fills these fields from the extraction. issue: the Linear issue of the extraction, after the runner filed it.
// extraction: the status of the extraction, true for filing while the runner files it, and the error of a filing that
// failed for good. Null when extractionId is null, or when the API has no extraction with the ID.
export const ReleaseTestFailure = PutTestFailure.extend({
  issue: IssueKey.nullable(),
  extraction: z.object({ status: ExtractionStatus, filing: z.boolean(), error: z.string().nullable() }).nullable(),
});

export const ReleaseStatus = z.enum(["running", "done", "failed"]);

// The tag of the GitHub release of a done release: "release-<number>" (ADR 0026).
export const ReleaseTag = z.string().regex(/^release-[1-9]\d*$/, "not a release tag");

// The URL of a GitHub release with a release tag. It has no user, query or fragment.
export const GithubReleaseUrl = z
  .string()
  .regex(/^https:\/\/github\.com\/[^/\s?#]+\/[^/\s?#]+\/releases\/tag\/release-[1-9]\d*$/, "not a GitHub release URL");

// The record of a release ops run (ADR 0023). POST /ops with release makes it with the run. The supervisor
// reports its end once, with PUT /runs/:id/release.
export const Release = z.object({
  id: Id,
  runId: Id,
  // The team of the run (ADR 0033). prevSha and number are of the releases of the team.
  team: Team,
  status: ReleaseStatus,
  // The SHA of HEAD at op_finish. Null while running, and when the run ended with no op_finish.
  sha: Sha.nullable(),
  // The sha of the newest done release of the team when the release started. Null for the first release of the team.
  prevSha: Sha.nullable(),
  // The step that did not exit 0, or op_health when each step exited 0 and the health was not healthy. Null while
  // running, for a done release, and when the supervisor has no result of op_execute: op_execute did not run, or a
  // restart or the end of the run with no PUT lost the result.
  failedStep: z.string().nullable(),
  prs: z.array(ReleasePr),
  // The commits on the main line that no PR brought, oldest first. Empty when prsError is set.
  commits: z.array(ReleaseCommit),
  // Why the supervisor could not read the PR list, the line that the run summary has. Then prs and commits are
  // empty. Null when the supervisor read the list, for a first release, while running, and when the release ended
  // with no PUT.
  prsError: z.string().nullable(),
  // The failed test files of the test phase of op_resolve, in the order of the phase. Empty with no failed test.
  testFailures: z.array(ReleaseTestFailure),
  startedAt: Timestamp,
  finishedAt: Timestamp.nullable(),
  // The publish of the release (ADR 0026). number: set when the release becomes done, the highest number of the team
  // + 1. Null for a running or failed release.
  number: z.number().int().positive().nullable(),
  // "release-<number>" after the GitHub release exists.
  tag: ReleaseTag.nullable(),
  githubUrl: GithubReleaseUrl.nullable(),
  // The issues that got the Linear comment of the release.
  commentedIssues: z.array(IssueKey),
  // Set when the GitHub release and each comment exist, or by the migration that adds number: then tag is null and
  // the release was not published (ADR 0026).
  publishedAt: Timestamp.nullable(),
  publishError: z.string().nullable(),
});

// One item of GET /releases: the release with the summary of its run. Null while the run runs, and when the run ended
// with no summary.
export const ReleaseListItem = Release.extend({ summary: z.string().nullable() });

// The body of PUT /runs/:id/release: the end of the release. The API fills the issue of each PR from the watches.
// prsError: why the PR list could not be read, with no PRs and no commits. A body with no prsError or no commits, from
// a supervisor before the field, gets null or no commits. Strict: any other field gives 400.
export const PutRelease = z
  .object({
    status: z.enum(["done", "failed"]),
    sha: Sha,
    failedStep: z.string().nullable(),
    // The url of each PR ends in /pull/ and its number.
    prs: z.array(
      ReleasePr.omit({ issue: true })
        .strict()
        .refine((pr) => pr.url.endsWith(`/pull/${pr.number}`), { message: "the url is not the PR of the number", path: ["url"] }),
    ),
    commits: z.array(ReleaseCommit.strict()).default([]),
    prsError: z.string().min(1).nullable().default(null),
    // The API fills the issue of each extraction. A body with no testFailures has none.
    testFailures: z.array(PutTestFailure.strict()).default([]),
  })
  .strict()
  .refine((r) => r.status !== "done" || r.failedStep === null, { message: "a done release has no failed step", path: ["failedStep"] })
  .refine((r) => r.prsError === null || (r.prs.length === 0 && r.commits.length === 0), {
    message: "a release with prsError has no PRs and no commits",
    path: ["prsError"],
  });

// GET /releases?unpublished=1: only the done releases with no publishedAt, oldest first. team: only the releases of
// the runs of the team.
export const ReleaseListQuery = z.object({ unpublished: z.literal("1").optional() }).extend(TeamFilter.shape);

// The body of PUT /releases/:id/publish: the publish check of the runner reports each step (ADR 0026). A null tag or
// githubUrl keeps the stored value. The API adds commentedIssues to the stored list. done: each step succeeded, and
// the API sets publishedAt and clears publishError. A done body has the tag and the GitHub URL. The tag and the
// GitHub URL have the number of the release, else 409. On a published release, a retry with the same body gets the
// stored release: done, no error, the stored tag and githubUrl, and each key of commentedIssues in the stored list.
// Any other body on a published release gets 409. Strict: any other field gives 400.
export const PutPublish = z
  .object({
    tag: ReleaseTag.nullable(),
    githubUrl: GithubReleaseUrl.nullable(),
    commentedIssues: z.array(IssueKey),
    done: z.boolean(),
    error: z.string().nullable(),
  })
  .strict()
  .refine((p) => p.tag === null || p.githubUrl === null || p.githubUrl.endsWith(`/releases/tag/${p.tag}`), {
    message: "the GitHub URL is not the release of the tag",
    path: ["githubUrl"],
  })
  .refine((p) => !p.done || p.error === null, { message: "a done publish has no error", path: ["error"] })
  .refine((p) => !p.done || (p.tag !== null && p.githubUrl !== null), {
    message: "a done publish has a tag and a GitHub URL",
    path: ["tag"],
  });

export type ReleasePr = z.infer<typeof ReleasePr>;
export type ReleaseCommit = z.infer<typeof ReleaseCommit>;
export type PutTestFailure = z.infer<typeof PutTestFailure>;
export type ReleaseTestFailure = z.infer<typeof ReleaseTestFailure>;
export type ReleaseStatus = z.infer<typeof ReleaseStatus>;
export type Release = z.infer<typeof Release>;
export type ReleaseListItem = z.infer<typeof ReleaseListItem>;
export type PutRelease = z.input<typeof PutRelease>;
export type ReleaseListQuery = z.infer<typeof ReleaseListQuery>;
export type PutPublish = z.infer<typeof PutPublish>;
