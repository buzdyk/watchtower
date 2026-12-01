import { z } from "zod";
import { Id, IssueKey, TeamFilter, Timestamp } from "./base.ts";
import { RunKind, SetWatchPr } from "./runs.ts";

// --- Asks --------------------------------------------------------------------

// An action that only the user can do, for example merge a PR, set a token or check a proof by hand. An agent
// records it with record_ask, and the run goes on: an ask has no options and no answer. The user does the action,
// then marks the ask done or dismisses it. The run does not learn of it.
export const AskStatus = z.enum(["open", "done", "dismissed"]);

export const Ask = z.object({
  id: Id,
  // The watch or the chat of the row: exactly one of the two is set (ADR 0038). A chat run records no ask, so only an
  // ask from before ADR 0038 has a chatId.
  watchId: Id.nullable(),
  chatId: Id.nullable(),
  runId: Id,
  title: z.string(),
  body: z.string(),
  status: AskStatus,
  // The page where the user does the action, and its label. Null when the agent gave no page.
  url: z.string().nullable(),
  urlLabel: z.string().nullable(),
  // The issue of the watch that asked. Null for an ask of a chat, and for an ops or a check watch: they have no issue
  // (ADR 0038).
  watchIssue: IssueKey.nullable(),
  // The title of that issue in the synced issues. Null when the store has no row for it.
  watchIssueTitle: z.string().nullable(),
  // The kind of the run that recorded the ask.
  runKind: RunKind.nullable(),
  // The chat that Chat started about the ask. Null before the first Chat.
  startedChatId: Id.nullable(),
  createdAt: Timestamp,
  // When the user marked the ask done or dismissed it. Null for an open ask.
  closedAt: Timestamp.nullable(),
});

// GET /asks. status: only the asks with this status. team: the team of the watch or the chat of the run.
export const AskListQuery = Ask.pick({ status: true }).partial().extend(TeamFilter.shape);

// The URL of the page of an action: http: or https: only, so a link on the card cannot run code or open a file. No
// user name or password: the card shows the URL to the user. The API stores the normalized URL, so "http:github.com/x"
// becomes "http://github.com/x" and is not a relative link. The 2000 characters are of the normalized URL.
const actionUrl = (url: string): URL | undefined => {
  try {
    return new URL(url);
  } catch {
    return undefined;
  }
};
const ActionUrl = z
  .string()
  .trim()
  .refine((url) => {
    const parsed = actionUrl(url);
    return parsed !== undefined && ["http:", "https:"].includes(parsed.protocol) && !parsed.username && !parsed.password;
  }, "an http: or https: URL with no user name or password")
  .overwrite((url) => actionUrl(url)?.href ?? url)
  .max(2000);

// A short label for the link to the url, for example "PR #12".
const UrlLabel = z.string().trim().min(1).max(40);

// The url of an action needs no label, but a label needs a url.
const hasUrlForLabel = (a: { url?: string; urlLabel?: string }) => a.urlLabel === undefined || a.url !== undefined;
const LABEL_NEEDS_URL = { message: "urlLabel needs a url", path: ["urlLabel"] };

// The API finds the watch from the run.
export const RecordAsk = z
  .object({
    runId: Id,
    title: z.string().trim().min(1),
    // The steps of the action. An ask without steps does not tell the user what to do.
    body: z.string().trim().min(1),
    // The page where the user does the action: a PR, a Linear issue or document, a GitHub release, a page of the web
    // app. Give it whenever the action has a page.
    url: ActionUrl.optional(),
    // Only with url. Without it the card shows "Open the page".
    urlLabel: UrlLabel.optional(),
    // As in CreateQuestion.
    toolCallId: z.string().min(1).optional(),
  })
  .refine(hasUrlForLabel, LABEL_NEEDS_URL);

// --- Release checks ----------------------------------------------------------

// A check that an agent can do only after the PR of its watch is on main and live (ADR 0024). The agent records it
// with record_check, and the run goes on. It waits for the first done release that brings the PR of its watch,
// or that starts after the merge of the PR. That release starts one check run, which does each check of the
// release and records a result for each. waiting: no done release started it yet. running: a check run has it.
// passed, failed, needs-user: the result of the check run. dropped: no release can bring the PR: the watch closed
// with no PR, the PR closed without a merge, or the PR is in another repo than the repo of the runner of its team.
// resultBody says why.
export const CheckStatus = z.enum(["waiting", "running", "passed", "failed", "needs-user", "dropped"]);

// The result that a check run gives for a check.
export const CheckResultKind = z.enum(["passed", "failed", "needs-user"]);

export const Check = z.object({
  id: Id,
  // The watch of the run that recorded the check. Its PR decides the release.
  watchId: Id,
  runId: Id,
  title: z.string(),
  // What to check, and what shows that it passed.
  body: z.string(),
  status: CheckStatus,
  // The release that started the check run. Null while waiting, and for a dropped check.
  releaseId: Id.nullable(),
  // The check run of the release. Null while waiting, and for a dropped check.
  checkRunId: Id.nullable(),
  // What the agent of the check run saw. Null until the result. For a dropped check: why no release runs it.
  resultBody: z.string().nullable(),
  // The extraction of a failed check, on the watch of the check run.
  extractionId: Id.nullable(),
  // The ask of a needs-user check, on the watch of the check run.
  askId: Id.nullable(),
  createdAt: Timestamp,
  // When the check got its result, or was dropped. Null while waiting or running.
  doneAt: Timestamp.nullable(),
});

// The body of POST /checks. The API finds the watch from the run. A chat, an ops and a check run record no check.
export const RecordCheck = z.object({
  runId: Id,
  title: z.string().trim().min(1),
  // What to check, and what shows that it passed. A check without it does not tell the check run what to do.
  body: z.string().trim().min(1),
  // As in CreateQuestion.
  toolCallId: z.string().min(1).optional(),
});

// The body of POST /checks/:id/result. runId: the check run of the check. A second result gives 409.
export const RecordCheckResult = z
  .object({
    runId: Id,
    result: CheckResultKind,
    // What the agent saw. For needs-user: the steps of the user.
    body: z.string().trim().min(1),
    // As in RecordAsk. The API copies them to the ask of a needs-user result. A passed or failed result makes no ask,
    // but the API still refuses a url or a label that RecordAsk refuses.
    url: ActionUrl.optional(),
    urlLabel: UrlLabel.optional(),
  })
  .refine(hasUrlForLabel, LABEL_NEEDS_URL);

// One item of GET /checks/waiting: a watch with a PR and at least one waiting check. The merged-PR poll of the
// runner reads it (ADR 0024). A waiting check of a watch with no PR is not in the list: Mark done drops it.
export const WaitingChecks = z.object({
  watchId: Id,
  prUrl: z.string().nullable(),
  doneAt: Timestamp.nullable(),
  prMergedAt: Timestamp.nullable(),
});

// Why the runner drops the waiting checks of a watch. closed: the PR of the done watch closed without a merge.
// other-repo: the PR is in another repo than the repo of the runner of its team, and only a release of that repo runs
// the check.
export const DropReason = z.enum(["closed", "other-repo"]);

// The body of POST /watches/:id/checks/drop. prUrl: the PR that the runner read. The API drops only while it is the
// PR of the watch, in the same repo. It drops for closed only on a done watch: the user can reopen the PR of an open watch.
export const DropChecks = z.object({ prUrl: SetWatchPr.shape.prUrl, reason: DropReason });

export type AskListQuery = z.input<typeof AskListQuery>;
export type AskStatus = z.infer<typeof AskStatus>;
export type Ask = z.infer<typeof Ask>;
export type RecordAsk = z.input<typeof RecordAsk>;
export type CheckStatus = z.infer<typeof CheckStatus>;
export type CheckResultKind = z.infer<typeof CheckResultKind>;
export type Check = z.infer<typeof Check>;
export type RecordCheck = z.input<typeof RecordCheck>;
export type RecordCheckResult = z.input<typeof RecordCheckResult>;
export type WaitingChecks = z.infer<typeof WaitingChecks>;
export type DropReason = z.infer<typeof DropReason>;
export type DropChecks = z.input<typeof DropChecks>;
