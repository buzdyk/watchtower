import { z } from "zod";
import { Id, IssueKey, Team, TeamFilter, Timestamp } from "./base.ts";
import { IssueBlocker } from "./teams.ts";

// --- Sighting hints ----------------------------------------------------------

// Jev reads an open sighting and answers one question: does the issue read like a specification (dev),
// or does it wander (scoping)? The hint is advice for the user. Nothing acts on it. Each hint stays, so
// the hints and the decisions are the data to calibrate the routing gate (WT-28).
export const HintAnswer = z.enum(["dev", "scoping"]);

// The answer of a sighting hint is dev when P(dev) is this value or more. The answer of an extraction
// hint is the most probable action when its probability is this value or more, else null (WT-22).
export const DEV_CUTOFF = 0.9;
export const hintAnswer = (pDev: number): HintAnswer => (pDev >= DEV_CUTOFF ? "dev" : "scoping");

export const SightingHint = z.object({
  sightingId: Id,
  // The updatedAt of the issue that Jev read.
  forUpdatedAt: Timestamp,
  // The Jev version, for example "jev-latest@1.14.0".
  model: z.string(),
  pDev: z.number(),
  answer: HintAnswer,
  createdAt: Timestamp,
});

// The API sets the answer from pDev.
export const CreateSightingHint = z.object({
  forUpdatedAt: Timestamp,
  model: z.string().min(1),
  pDev: z.number().min(0).max(1),
});

// An open sighting with no hint for the updatedAt of its issue, with the text that Jev reads.
export const PendingHint = z.object({
  sightingId: Id,
  issue: IssueKey,
  title: z.string(),
  description: z.string(),
  updatedAt: Timestamp,
});

// --- Sightings ---------------------------------------------------------------

// A sighting is a new issue in the inbox that waits for a decision of the user. It is not yet work in
// Watch Tower. The user dismisses it or starts a watch on its issue.
export const SightingStatus = z.enum(["open", "dismissed", "watched"]);

export const Sighting = z.object({
  id: Id,
  issue: IssueKey,
  // The team of the sighting: the team of the issue row at its last write by a sync, kept after the row goes
  // (ADR 0033). Not the prefix of the key.
  team: Team,
  status: SightingStatus,
  // The message of the decision: the first user message of the run that the decision started, or the reason
  // for a dismiss. Null when the decision had no message.
  message: z.string().nullable(),
  // The watch that the decision started.
  watchId: Id.nullable(),
  createdAt: Timestamp,
  decidedAt: Timestamp.nullable(),
  // The title, the description and the Linear status of the issue, from the synced issues. The API reads them
  // when it sends the sighting, so they follow each sync. They are null when the store has no row for the issue.
  issueTitle: z.string().nullable(),
  issueDescription: z.string().nullable(),
  issueStatus: z.string().nullable(),
  // The issues that block the issue, from the synced relations.
  issueBlockers: z.array(IssueBlocker),
  // The hint for the current updatedAt of the issue. Null until Jev answers, and after the issue changes.
  hint: SightingHint.nullable(),
});

// GET /sightings. status: only the sightings with this status. team: the team of the sighting.
export const SightingListQuery = Sighting.pick({ status: true }).partial().extend(TeamFilter.shape);

// Scope starts a watch on the issue with a scoping run, and dev with a dev run. A dev run needs the issue in
// SIGHTING_DEV_STATUSES. Dismiss takes the sighting out of the inbox and starts nothing.
export const SightingAction = z.enum(["dismiss", "scope", "dev"]);

// The message of a decision is optional. A blank message is stored as null.
const decisionMessage = z
  .string()
  .nullable()
  .default(null)
  .transform((m) => (m && m.trim() ? m : null));

export const DecideSighting = z.object({
  action: SightingAction,
  // The reason for a dismiss, or the first user message of the run.
  message: decisionMessage,
});

export type SightingListQuery = z.input<typeof SightingListQuery>;
export type SightingStatus = z.infer<typeof SightingStatus>;
export type Sighting = z.infer<typeof Sighting>;
export type SightingAction = z.infer<typeof SightingAction>;
export type HintAnswer = z.infer<typeof HintAnswer>;
export type SightingHint = z.infer<typeof SightingHint>;
export type CreateSightingHint = z.input<typeof CreateSightingHint>;
export type PendingHint = z.infer<typeof PendingHint>;
export type DecideSighting = z.input<typeof DecideSighting>;
