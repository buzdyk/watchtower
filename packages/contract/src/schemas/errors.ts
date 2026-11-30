import { z } from "zod";

// --- Errors ------------------------------------------------------------------

export const ApiError = z.object({
  error: z.string(),
  issues: z.array(z.object({ path: z.string(), message: z.string() })).optional(),
});

export type ApiError = z.infer<typeof ApiError>;
