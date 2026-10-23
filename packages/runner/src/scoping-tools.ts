import { tool, type SdkMcpToolDefinition } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import type { LinearPort } from "./linear.ts";
import { checkSpec } from "./spec.ts";

export type ScopingToolContext = {
  issue: string;
  linear: LinearPort;
};

type CallToolResult = Awaited<ReturnType<SdkMcpToolDefinition["handler"]>>;
type Run = (send: () => Promise<unknown>) => Promise<CallToolResult>;

export const WRITE_SPEC = "write_spec";
export const BEFORE_SCOPING = "Description before scoping";

// The tool of a scoping session: write the spec to the issue and move it to Todo.
export function createScopingTools({ issue, linear }: ScopingToolContext, run: Run) {
  let wroteSpec = false;

  const tools: SdkMcpToolDefinition<any>[] = [
    tool(
      WRITE_SPEC,
      'Write the spec to the Linear issue and move the issue to Todo. The spec is Markdown with the sections "## What", "## Scope", "## Done when" and "## Open". The session ends after this call.',
      { spec: z.string() },
      ({ spec }) =>
        run(async () => {
          const problems = checkSpec(spec);
          if (problems.length) throw new Error(`${problems.join(" ")} Fix the spec, then call write_spec again.`);
          const before = (await linear.getIssue(issue)).description.trim();
          await linear.comment(issue, `${BEFORE_SCOPING}:\n\n${before || "The issue had no description."}`);
          await linear.setDescription(issue, spec.trim());
          await linear.setStatus(issue, "Todo");
          wroteSpec = true;
          return { status: "spec written, issue in Todo" };
        }),
    ),
  ];

  return { tools, wroteSpec: () => wroteSpec };
}
