import { z } from "zod";
import { Id, IssueKey, Team, Timestamp, Via } from "./base.ts";
import { Sha } from "./activity.ts";

// --- Watches -----------------------------------------------------------------

// The decision of the merge rule (mergeVerdict in merge.ts).
export const MergeDecision = z.enum(["merge", "wait", "hold"]);

// Who did an action: the user, an agent of a run, Watch Tower itself (the api, the runner or Jev), or the
// overseer session (/oversee) with the token of the user (ADR 0040). Scope or Dev on a sighting is an action of its
// writer, not of Watch Tower.
export const Actor = z.enum(["user", "agent", "watchtower", "overseer"]);

// A watch holds all the work on one topic or ticket: its messages, its runs and its extractions.
// It can link to one Linear issue, or to none.
export const Watch = z.object({
  id: Id,
  issue: IssueKey.nullable(),
  // The team of the watch (ADR 0033): the team of the row of its issue when the watch started, else the team of the
  // request, the team that the user picked for a chat, and WT for an ops or a check watch. Only the runner of the team claims the runs of the watch. It does not change:
  // when the issue leaves the team, the watch ends. WT when the body has none, for example from an older api.
  team: Team.default("WT"),
  createdAt: Timestamp,
  // When the user marked the watch done, the merge of its PR did, or its ops run ended. Null while the watch is
  // open. Only the end of an ops run sets it from a run status. A new question of a run of the watch sets it back
  // to null.
  doneAt: Timestamp.nullable(),
  // The pull request of the watch, and the PR that a handoff, merge or answer run works on. Null until the watch
  // has a PR.
  prUrl: z.string().url().nullable(),
  // When the watch got its PR. Null while the watch has no PR.
  prOpenedAt: Timestamp.nullable(),
  // When the PR of the watch merged. Null until the runner sees the merge. A new PR sets it back to null.
  prMergedAt: Timestamp.nullable(),
  // When the merge of the PR marked the watch done. The merge marks a watch done only once: a reopen keeps
  // this time, so a watch that the user reopens stays open. A new PR sets it back to null.
  mergeDoneAt: Timestamp.nullable(),
  // The last verdict of the merge rule on the open PR of the watch (ADR 0021), and the PR head that it read.
  // The merge check of the runner writes it, only when the verdict changes. at: when the verdict last changed, not
  // the time of the last check. Null until the first check. A new PR sets it back to null.
  mergeVerdict: z
    .object({ decision: MergeDecision, reasons: z.array(z.string()), headSha: Sha, at: Timestamp })
    .nullable(),
  // Who started the watch. Null for a watch from before the store recorded it.
  startedBy: Actor.nullable(),
  // overseer when the overseer sent the start (WRITER_HEADERS). Null for each other start.
  startedVia: Via.default(null),
  // True: each handoff run of the watch gets the shape shots and full, each with the reason user, and the runner
  // does not call Jev (ADR 0031). POST /watches/:id/full-handoff sets it. False for a watch from before the flag.
  fullHandoff: z.boolean(),
  // True for the watch of the test PR of the release checks (ADR 0027): POST /watches with stopFirstRun, or
  // POST /watches/:id/pr with testPr, sets it. Nothing clears it. False when the body has none, for example from an
  // older api.
  testPr: z.boolean().default(false),
});

export type Watch = z.infer<typeof Watch>;
export type Actor = z.infer<typeof Actor>;
export type MergeDecision = z.infer<typeof MergeDecision>;
