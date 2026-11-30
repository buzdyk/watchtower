import { z } from "zod";
import { Id, INT4_MAX, IssueKey, Timestamp } from "./base.ts";
import { Sha } from "./activity.ts";

// --- Reviews -----------------------------------------------------------------

export const Severity = z.enum(["blocking", "non-blocking"]);
export const Side = z.enum(["LEFT", "RIGHT"]);
export const Triage = z.enum(["fix", "answer", "file"]);

// The status of an extraction. See Extractions below.
export const ExtractionStatus = z.enum(["unfiled", "filed", "dropped", "fixing", "fixed"]);

export const FindingAnswer = z.object({
  id: Id,
  findingId: Id,
  triage: Triage,
  body: z.string(),
  // fix: the commit and the pinning test.
  fixedIn: z.string().nullable(),
  pinningTest: z.string().nullable(),
  // file: the linked issue. With an extraction, the API gives the Linear issue of the extraction once the user
  // files it, and null before that.
  linkedIssue: IssueKey.nullable(),
  // file: the extraction on the watch that holds the finding as work, when it has no Linear issue yet (WT-141).
  extractionId: Id.nullable(),
  // The status of the extraction, so that a reviewer sees a dropped or a fixed extraction (WT-878). Null when
  // extractionId is null.
  extractionStatus: ExtractionStatus.nullable(),
  authorRunId: Id,
  createdAt: Timestamp,
});

export const CreateFindingAnswer = z
  .object({
    triage: Triage,
    body: z.string().min(1),
    fixedIn: z.string().nullable().default(null),
    pinningTest: z.string().nullable().default(null),
    linkedIssue: IssueKey.nullable().default(null),
    extractionId: Id.nullable().default(null),
    authorRunId: Id,
  })
  .refine((a) => a.triage !== "fix" || (a.fixedIn !== null && a.pinningTest !== null), {
    message: "a fix needs fixedIn and pinningTest",
  })
  .refine((a) => a.triage !== "file" || (a.linkedIssue === null) !== (a.extractionId === null), {
    message: "a filed finding needs linkedIssue or extractionId, not both",
  })
  .refine((a) => a.triage === "file" || a.extractionId === null, {
    message: "only a filed finding takes extractionId",
  });

// open: no answer yet, or the reviewer disputed the last answer. answered: an answer waits for a verdict.
// accepted: the reviewer accepted the last answer.
export const FindingStatus = z.enum(["open", "answered", "accepted"]);
export const Verdict = z.enum(["accepted", "disputed"]);

// Only the reviewer run of the round gives a verdict on an answered finding.
export const FindingVerdict = z.object({
  id: Id,
  findingId: Id,
  verdict: Verdict,
  body: z.string(),
  authorRunId: Id,
  createdAt: Timestamp,
});

export const CreateFindingVerdict = z.object({
  verdict: Verdict,
  body: z.string().min(1),
  authorRunId: Id,
});

export const Finding = z.object({
  id: Id,
  reviewId: Id,
  // B1, B2 for blocking; N1, N2 for non-blocking.
  label: z.string().regex(/^[BN]\d+$/),
  severity: Severity,
  path: z.string(),
  line: z.number().int().positive().max(INT4_MAX),
  endLine: z.number().int().positive().max(INT4_MAX).nullable(),
  side: Side,
  scenario: z.string(),
  fix: z.string(),
  pinningTest: z.string().nullable(),
  status: FindingStatus,
  // The thread of the finding: its answers and the verdicts on them, each oldest first.
  answers: z.array(FindingAnswer),
  verdicts: z.array(FindingVerdict),
  createdAt: Timestamp,
});

export const CreateFinding = z.object({
  label: z.string().regex(/^[BN]\d+$/),
  severity: Severity,
  path: z.string().min(1),
  line: z.number().int().positive().max(INT4_MAX),
  endLine: z.number().int().positive().max(INT4_MAX).nullable().default(null),
  side: Side.default("RIGHT"),
  scenario: z.string().min(1),
  fix: z.string().min(1),
  pinningTest: z.string().nullable().default(null),
});

export const Review = z.object({
  id: Id,
  repo: z.string().regex(/^[^/\s]+\/[^/\s]+$/, "owner/name"),
  pr: z.number().int().positive().max(INT4_MAX),
  headSha: z.string().regex(/^[0-9a-f]{7,40}$/),
  reviewerRunId: Id,
  // The PR head that the closed round covers. Null until the reviewer closes the round, and again after a
  // new finding, a new answer or a verdict.
  coversSha: Sha.nullable(),
  findings: z.array(Finding),
  createdAt: Timestamp,
});

export const CreateReview = z.object({
  repo: Review.shape.repo,
  pr: Review.shape.pr,
  headSha: Review.shape.headSha,
  reviewerRunId: Id,
});

// The query of GET /reviews. path: the rounds with at least one finding on one of these paths, an exact match. Each
// round has all its findings. limit: the newest rounds to that number. No limit: all the rounds.
export const ListReviews = z.object({
  repo: Review.shape.repo.optional(),
  pr: Review.shape.pr.optional(),
  path: z.array(CreateFinding.shape.path).min(1).optional(),
  limit: z.number().int().min(1).max(100).optional(),
});
// The reviewer run closes the round at the PR head that it covers: each blocking finding is accepted, and each
// non-blocking finding is answered or accepted.
export const CloseReview = z.object({
  coversSha: Sha,
  authorRunId: Id,
});

export type Severity = z.infer<typeof Severity>;
export type Side = z.infer<typeof Side>;
export type Triage = z.infer<typeof Triage>;
export type FindingAnswer = z.infer<typeof FindingAnswer>;
export type CreateFindingAnswer = z.input<typeof CreateFindingAnswer>;
export type Finding = z.infer<typeof Finding>;
export type FindingStatus = z.infer<typeof FindingStatus>;
export type Verdict = z.infer<typeof Verdict>;
export type FindingVerdict = z.infer<typeof FindingVerdict>;
export type CreateFindingVerdict = z.input<typeof CreateFindingVerdict>;
export type CloseReview = z.input<typeof CloseReview>;
export type CreateFinding = z.input<typeof CreateFinding>;
export type Review = z.infer<typeof Review>;
export type ListReviews = z.infer<typeof ListReviews>;
export type CreateReview = z.input<typeof CreateReview>;
export type ExtractionStatus = z.infer<typeof ExtractionStatus>;
