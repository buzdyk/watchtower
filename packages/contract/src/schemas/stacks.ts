import { z } from "zod";
import { Id, IssueKey, Timestamp } from "./base.ts";
import { RunKind, RunStackService, RunStatus } from "./runs.ts";

// --- Stacks ------------------------------------------------------------------

// One worktree stack of the host in the snapshot of the runner (ADR 0032). services and error as in RunStack:
// one of them, not both.
export const StackReport = z.object({
  // COMPOSE_PROJECT_NAME. Shown only. No route acts on a stack by it.
  project: z.string().min(1),
  // The directory of the first compose file of the project (ConfigFiles of docker compose ls).
  worktree: z.string().min(1),
  // The newest run of the worktree. Null when the worktree has no run. The API stores null for an id that is
  // not a run.
  runId: Id.nullable(),
  // Null when the runner could not read the stack. Empty when the project has no container.
  services: z.array(RunStackService).nullable(),
  // Why the runner could not read the stack. Null when services is not null.
  error: z.string().min(1).max(500).nullable(),
});

// The body of PUT /stacks: all the worktree stacks of the host, or the error of docker compose ls. Strict: a
// field that the schema does not have gives 400.
export const PutStacks = z
  .object({
    stacks: z
      .array(
        StackReport.extend({ services: z.array(RunStackService.strict()).nullable() })
          .strict()
          .refine((r) => (r.services === null) !== (r.error === null), {
            message: "give services or error, not both",
            path: ["error"],
          }),
      )
      .nullable()
      .refine((stacks) => stacks === null || new Set(stacks.map((s) => s.project)).size === stacks.length, {
        message: "two stacks have the same project",
      }),
    // Why docker compose ls failed. Null when stacks is not null.
    error: z.string().min(1).max(500).nullable(),
  })
  .strict()
  .refine((r) => (r.stacks === null) !== (r.error === null), {
    message: "give stacks or error, not both",
    path: ["error"],
  });

// The run of a stack and its watch. watchDone: the user or the merge marked the watch done.
export const StackRun = z.object({
  id: Id,
  watchId: Id,
  issue: IssueKey.nullable(),
  kind: RunKind.nullable(),
  status: RunStatus,
  watchDone: z.boolean(),
});

// The last snapshot of the worktree stacks of the host. A new snapshot replaces it as a whole. reportedAt is
// set by the API with its own clock, null before the first snapshot. stacks is in the order of project.
export const Stacks = z.object({
  reportedAt: Timestamp.nullable(),
  error: z.string().nullable(),
  stacks: z.array(StackReport.extend({ run: StackRun.nullable() })),
});

export type StackReport = z.infer<typeof StackReport>;
export type PutStacks = z.input<typeof PutStacks>;
export type StackRun = z.infer<typeof StackRun>;
export type Stacks = z.infer<typeof Stacks>;
