import { z } from "zod";
import { Id, IssueKey, Timestamp } from "./base.ts";

// --- Drafts ------------------------------------------------------------------

// During scoping, Watch Tower holds the spec drafts of an epic (ADR 0008). An epic is a parent issue
// and its sub-issues. A single issue is an epic without children. The draft has the key of the parent.

// A proposed child that has no issue yet, for example "new-retry-the-sync".
export const NewRef = z.string().regex(/^new-[a-z0-9]+(-[a-z0-9]+)*$/, 'a proposed child: "new-<slug>"');
// An issue key, or the ref of a proposed child.
export const DraftRef = z.union([IssueKey, NewRef]);

export const DraftAction = z.enum(["update", "create", "cancel"]);

// The issue when the runner read it: its Linear updatedAt, and textHash, the sha256 hex of
// `${title}\n${description}`. Null on a member of an old draft. Then the drift check compares the
// updatedAt in Linear with the later of updatedAt and the linearUpdatedAt of the doc.
export const EpicMember = z.object({
  key: IssueKey,
  updatedAt: Timestamp,
  textHash: z.string().nullable().default(null),
});

export const DraftDoc = z.object({
  ref: DraftRef,
  action: DraftAction,
  title: z.string(),
  // Empty for "cancel".
  markdown: z.string(),
  // Refs in the same draft.
  blockedBy: z.array(DraftRef),
  // checkSpec on markdown.
  problems: z.array(z.string()),
  // The steps of the publish. A retry skips the steps that are done. A save clears writtenAt,
  // relatedAt and publishedAt, and keeps linearKey.
  // Step 1, a "new-" ref only: the issue that the publish made. A "cancel" of the ref keeps it.
  linearKey: IssueKey.nullable(),
  // Step 2: the publish wrote the description, and the title of a "create" doc.
  writtenAt: Timestamp.nullable(),
  // Step 3: the publish set blockedBy as Linear relations.
  relatedAt: Timestamp.nullable(),
  // Step 4: the publish moved the issue to Canceled for "cancel", and to Todo from Backlog or Scoping. An
  // issue in another status keeps it.
  publishedAt: Timestamp.nullable(),
  // The markdown before the first save of the current turn. Null for a new doc.
  previous: z.string().nullable(),
  // From the epic member, or the updatedAt after a write of the publish when that is later. Null for
  // "create". The drift check of the publish uses it for a member with no textHash.
  linearUpdatedAt: Timestamp.nullable(),
});

// The steps of the publish. check: the runner reads the epic in Linear again, before step 1.
// complete: step 5, completedAt and the end of the run.
export const PublishStep = z.enum(["check", "create", "write", "relate", "move", "complete"]);
// The steps that store their result on a doc.
export const DocPublishStep = PublishStep.extract(["create", "write", "relate", "move"]);

// Why the last publish stopped. A new publish goes on from the step that failed.
export const PublishFailure = z.object({
  step: PublishStep,
  // The doc of the step that failed. Null for check and complete.
  ref: DraftRef.nullable(),
  error: z.string().min(1),
  // check: the issues that changed in Linear after the run read them. The runner gives them to the
  // agent with the next user message. Until a turn of the agent ends with no error, the failure stays,
  // and each publish stops on these issues.
  changed: z.array(IssueKey),
});

export const ScopingDraft = z.object({
  root: IssueKey,
  // The run that may change the draft.
  runId: Id,
  // The root first, then its children. The textHash is the baseline of the drift check.
  members: z.array(EpicMember),
  // In the order of their first save.
  docs: z.array(DraftDoc),
  // Set by the publish (step 5). From then on, Linear is the source of truth for the epic.
  completedAt: Timestamp.nullable(),
  updatedAt: Timestamp,
  // True while a scoping-complete wakeup waits for the runner.
  publishing: z.boolean(),
  publishFailure: PublishFailure.nullable(),
  // Why the draft cannot publish any more: the root issue is closed, or a dev, handoff, merge or answer run on
  // the root started after the scoping run of the draft. Null for a published draft. A new scoping run on the
  // root opens the draft again and clears it.
  outdated: z.string().nullable(),
});

// The runner opens the draft at the start of the run: the root first, then its children.
export const OpenDraft = z
  .object({ runId: Id, members: z.array(EpicMember).min(1) })
  .refine((d) => new Set(d.members.map((m) => m.key)).size === d.members.length, {
    message: "member keys must be unique",
    path: ["members"],
  });

const draftDocShape = {
  ref: DraftRef,
  action: DraftAction,
  title: z.string().trim().min(1),
  markdown: z.string().default(""),
  blockedBy: z
    .array(DraftRef)
    .refine((refs) => new Set(refs).size === refs.length, "blockedBy refs must be unique")
    .default([]),
};

// A proposed child is created. An issue is updated or canceled. A proposed child that the publish made in
// Linear can also be canceled: the API checks that its doc has a linearKey.
const refFitsAction = (d: { ref: string; action: DraftAction }) =>
  d.action === "create"
    ? NewRef.safeParse(d.ref).success
    : d.action === "update"
      ? IssueKey.safeParse(d.ref).success
      : DraftRef.safeParse(d.ref).success;
const refFitsActionMessage = {
  message: 'use a "new-<slug>" ref for create, an issue key for update, and either for cancel',
  path: ["ref"],
};

// The input of the save_draft tool and the payload of the API (ADR 0004).
export const SaveDraftDoc = z.object(draftDocShape).refine(refFitsAction, refFitsActionMessage);

// The runner supplies runId and turn: one turn ID for each query call.
export const SaveDraftDocRequest = z
  .object({ ...draftDocShape, runId: Id, turn: Id })
  .refine(refFitsAction, refFitsActionMessage);

export const DraftRun = z.object({ runId: Id });

// The runner stores the result of a step on the doc. "create" stores the key of the new issue.
// linearUpdatedAt: the updatedAt of the issue after the write of the step. It becomes the linearUpdatedAt
// of the doc, so a doc that is saved again does not read the write of the publish as a change in Linear.
// textHash: on "write", the sha256 hex of `${title}\n${description}` that Linear stored after the write. It
// becomes the textHash of the member of the issue, so the drift check compares against the text that the
// publish wrote, also after a save of the doc sets writtenAt to null.
export const MarkDraftDoc = z
  .object({
    runId: Id,
    step: DocPublishStep,
    linearKey: IssueKey.optional(),
    linearUpdatedAt: Timestamp.optional(),
    textHash: z.string().regex(/^[0-9a-f]{64}$/, "a sha256 hex").optional(),
  })
  .refine((m) => (m.step === "create") === (m.linearKey !== undefined), {
    message: 'give linearKey with the step "create" only',
    path: ["linearKey"],
  })
  .refine((m) => m.textHash === undefined || m.step === "write", {
    message: 'give textHash with the step "write" only',
    path: ["textHash"],
  });

// The runner ends the publish of the wakeup: it stores the failure, or sets completedAt.
export const FailPublish = z.object({ runId: Id, wakeupId: Id, failure: PublishFailure });
export const FinishPublish = z.object({ runId: Id, wakeupId: Id });

export type NewRef = z.infer<typeof NewRef>;
export type DraftRef = z.infer<typeof DraftRef>;
export type DraftAction = z.infer<typeof DraftAction>;
export type EpicMember = z.infer<typeof EpicMember>;
export type DraftDoc = z.infer<typeof DraftDoc>;
export type ScopingDraft = z.infer<typeof ScopingDraft>;
export type OpenDraft = z.input<typeof OpenDraft>;
export type SaveDraftDoc = z.input<typeof SaveDraftDoc>;
export type SaveDraftDocRequest = z.input<typeof SaveDraftDocRequest>;
export type DraftRun = z.input<typeof DraftRun>;
export type PublishStep = z.infer<typeof PublishStep>;
export type DocPublishStep = z.infer<typeof DocPublishStep>;
export type PublishFailure = z.infer<typeof PublishFailure>;
export type MarkDraftDoc = z.input<typeof MarkDraftDoc>;
export type FailPublish = z.input<typeof FailPublish>;
export type FinishPublish = z.input<typeof FinishPublish>;
