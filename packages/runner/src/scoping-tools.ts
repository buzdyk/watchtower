import { tool, type SdkMcpToolDefinition } from "@anthropic-ai/claude-agent-sdk";
import { DraftRef, SaveDraftDoc, type Client } from "@watchtower/contract";
import type { z } from "zod";

export type ScopingToolContext = {
  client: Client;
  runId: string;
  // The root issue of the epic: the key of the draft.
  root: string;
  // One turn ID for each query call. The first save of a ref in a turn keeps the markdown before it.
  turn: string;
};

type CallToolResult = Awaited<ReturnType<SdkMcpToolDefinition["handler"]>>;
type Call = <S extends z.ZodType>(
  schema: S,
  input: unknown,
  send: (input: z.output<S>) => Promise<unknown>,
) => Promise<CallToolResult>;
type Run = (send: () => Promise<unknown>) => Promise<CallToolResult>;

export const SAVE_DRAFT = "save_draft";
export const DROP_DRAFT = "drop_draft";
export const GET_DRAFT = "get_draft";

// The tools of a scoping run on an issue. Watch Tower holds the spec drafts of the epic until
// the publish (ADR 0008). A save does not end the run.
export function createScopingTools({ client, runId, root, turn }: ScopingToolContext, call: Call, run: Run) {
  const tools: SdkMcpToolDefinition<any>[] = [
    tool(
      SAVE_DRAFT,
      'Save one spec document of the epic in Watch Tower. ref: an issue key of the epic, or "new-<slug>" for a proposed child. action: "update" for an issue of the epic, "create" for a proposed child, "cancel" for a child that the epic no longer needs (no markdown, no blockedBy), also for a "new-<slug>" that the publish made in Linear. blockedBy: refs in the same draft. The markdown has the sections "## What", "## Scope", "## Done when" and "## Open", and "## Contract" when an interface changes. A second save of a ref replaces the document. A Canceled issue keeps its status: the publish writes its spec but does not move it. The run goes on.',
      SaveDraftDoc.shape,
      (args) =>
        call(SaveDraftDoc, args, async (input) => {
          const draft = await client.drafts.save(root, { ...input, runId, turn });
          const problems = draft.docs.find((d) => d.ref === input.ref)?.problems ?? [];
          return problems.length
            ? { ref: input.ref, status: "saved with problems. Fix them and save again.", problems }
            : { ref: input.ref, status: "saved" };
        }),
    ),
    tool(
      DROP_DRAFT,
      'Drop the document of a proposed child ("new-<slug>"). To drop an issue of the epic, or a proposed child that the publish made in Linear, save it with action "cancel".',
      { ref: DraftRef },
      ({ ref }) =>
        run(async () => {
          await client.drafts.drop(root, ref, { runId });
          return { ref, status: "dropped" };
        }),
    ),
    tool(GET_DRAFT, "Get the draft of the epic: its members and the documents saved so far.", {}, () =>
      run(() => client.drafts.get(root)),
    ),
  ];

  return { tools };
}
