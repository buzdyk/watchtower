import { z } from "zod";
import { Id, Timestamp, Via } from "./base.ts";
import { Sha } from "./activity.ts";
import { HandBackReason, RunKind } from "./runs.ts";

// --- Digest ------------------------------------------------------------------

// GET /watches/:id/digest: the facts of the earlier runs of a watch, for the first message of a new run (WT-948). No
// transcripts, no tool output, no subagent reports and no review findings.
export const DigestQuery = z.object({
  // Only the items of the runs of the watch created before this run. 404 when the run is not in the watch.
  before: Id,
});

export const DigestRun = z.object({ id: Id, kind: RunKind.nullable() });

// Each item has its run and head: the newest commit of the exchanges of the watch that ended at or before at. Null
// when no such exchange has commits.
const digestItem = { at: Timestamp, run: DigestRun, head: Sha.nullable() };

export const DigestItem = z.discriminatedUnion("kind", [
  // A question that the user or the overseer answered. option: the label of the picked option, null for a text answer.
  z.object({ kind: z.literal("answer"), ...digestItem, question: z.string(), option: z.string().nullable(), text: z.string().nullable(), answeredBy: z.string(), via: Via }),
  // A record_decision of the agent: pick is the label of the option, reason is the text of the answer.
  z.object({ kind: z.literal("decision"), ...digestItem, question: z.string(), pick: z.string(), reason: z.string() }),
  // A user message of the watch that is not withdrawn. run: the newest run created before it, else null. writer:
  // overseer when the overseer sent it.
  z.object({ kind: z.literal("message"), ...digestItem, run: DigestRun.nullable(), text: z.string(), writer: z.enum(["user", "overseer"]) }),
  // An earlier run that ended done or failed. text: its last message of the main agent (no subagent, no note), else null.
  z.object({ kind: z.literal("run-end"), ...digestItem, status: z.enum(["done", "failed"]), text: z.string().nullable() }),
  // An earlier run with a hand_back (Run.handBack).
  z.object({ kind: z.literal("hand-back"), ...digestItem, reason: HandBackReason.nullable(), gap: z.string() }),
]);

// Oldest first, by at.
export const Digest = z.object({ items: z.array(DigestItem) });

export type DigestRun = z.infer<typeof DigestRun>;
export type DigestItem = z.infer<typeof DigestItem>;
export type Digest = z.infer<typeof Digest>;
