import { z } from "zod";
import { TeamFilter } from "./base.ts";
import { Watch } from "./watches.ts";
import { OpsAction } from "./handoff.ts";
import { Run, RunKind, RunStatus } from "./runs.ts";
import { Issue } from "./teams.ts";
import { ReleaseTag } from "./releases.ts";

// --- In progress -------------------------------------------------------------

// GET /in-progress.
export const InProgressQuery = TeamFilter;

// A row of the In progress list: a watch that is not done, and the facts that tell the user what it is
// and what it waits for.
export const InProgressWatch = Watch.extend({
  // The title and the Linear status of the issue, from the synced issues. Null for a watch without an
  // issue, or when the store has no row for the issue.
  issueTitle: z.string().nullable(),
  issueStatus: z.string().nullable(),
  runCount: z.number().int().nonnegative(),
  // The runs of the watch with status "done".
  doneRuns: z.number().int().nonnegative(),
  // The newest run. Null for a watch with no run.
  latestRun: Run.nullable(),
  // The branch of the newest run of the watch that has a branch. Null when no run has a branch. A queued run gets its
  // branch only at the start of its turn, so latestRun.branch can be null on a watch with a branch.
  branch: z.string().nullable(),
  // The questions of the runs of the watch that wait (Question.waits).
  openQuestions: z.number().int().nonnegative(),
  unfiledExtractions: z.number().int().nonnegative(),
  // True while a user message waits for the agent.
  messageWaits: z.boolean(),
});

// --- Done --------------------------------------------------------------------

// A row of the Done list: a done watch, or a closed issue that has no watch. An issue row has only
// the fields that the list shows, not the description.
export const DoneIssue = Issue.pick({ key: true, title: true, status: true, prs: true, closedAt: true, updatedAt: true });

// How a watch became done: a merge, the end of its ops or check run, the end of an issue that left its team, a close
// of Watch Tower with no work left, else Mark done. The same order as the watch-done event of the feed.
export const DoneHow = z.enum(["merge", "run", "left-team", "no-work", "user"]);

// A done watch, with the same title facts as InProgressWatch, and the facts that its row shows.
export const DoneWatch = Watch.extend({
  issueTitle: z.string().nullable(),
  issueStatus: z.string().nullable(),
  // The kind of the first run. Null for a watch with no run, or a first run from before the kind was stored.
  firstRunKind: RunKind.nullable(),
  // The ops run of an ops watch: its action, its status, and the tag of its release. tag: null for an action
  // other than release, and for a release with no tag. Null for a watch that is not an ops watch.
  ops: z.object({ action: OpsAction, status: RunStatus, tag: ReleaseTag.nullable() }).nullable(),
  runCount: z.number().int().nonnegative(),
  doneHow: DoneHow,
});

export const DoneRow = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("watch"), watch: DoneWatch }),
  z.object({ kind: z.literal("issue"), issue: DoneIssue }),
]);

// The default limit of a read of the Done list.
export const DONE_LIMIT = 50;
// The highest limit of a read of the Done list.
export const DONE_MAX = 1000;

export const DoneQuery = z
  .object({ limit: z.coerce.number().int().min(1).max(DONE_MAX).default(DONE_LIMIT) })
  .extend(TeamFilter.shape);

export type InProgressWatch = z.infer<typeof InProgressWatch>;
export type DoneWatch = z.infer<typeof DoneWatch>;
export type DoneHow = z.infer<typeof DoneHow>;
export type InProgressQuery = z.input<typeof InProgressQuery>;
export type DoneIssue = z.infer<typeof DoneIssue>;
export type DoneRow = z.infer<typeof DoneRow>;
