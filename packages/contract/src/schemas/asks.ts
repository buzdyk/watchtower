import { z } from "zod";
import { Id, IssueKey, TeamFilter, Timestamp } from "./base.ts";
import { RunKind } from "./runs.ts";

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

export type AskListQuery = z.input<typeof AskListQuery>;
export type AskStatus = z.infer<typeof AskStatus>;
export type Ask = z.infer<typeof Ask>;
export type RecordAsk = z.input<typeof RecordAsk>;
