import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { ApiError } from "@watchtower/contract";

export class HttpError extends Error {
  constructor(
    readonly status: ContentfulStatusCode,
    readonly body: ApiError,
  ) {
    super(body.error);
  }
}

export const notFound = (what: string) => new HttpError(404, { error: `${what} not found` });
export const conflict = (error: string) => new HttpError(409, { error });
// The 409s of a second active run: from the checks, and from the indexes on the active runs.
export const issueHasActiveRun = (issue: string) =>
  conflict(`issue ${issue} already has a queued, running, waiting or interrupted run`);
export const watchHasActiveRun = () => conflict("the watch already has a queued, running, waiting or interrupted run");

// The 409 of requireNoActiveRun for a unique violation (23505) of an index on the active runs, or undefined.
// The store holds the rule, so a write that the check did not stop gets the same error. drizzle puts the error
// of the driver in `cause`.
export function activeRunConflict(err: unknown): HttpError | undefined {
  const pg = err instanceof Error ? (err.cause ?? err) : err;
  if (typeof pg !== "object" || pg === null) return undefined;
  const { code, constraint, detail } = pg as { code?: unknown; constraint?: unknown; detail?: unknown };
  if (code !== "23505") return undefined;
  if (constraint === "runs_active_watch_unique") return watchHasActiveRun();
  if (constraint !== "runs_active_issue_unique") return undefined;
  const issue = typeof detail === "string" ? /^Key \(issue\)=\((.*)\) already exists\.$/.exec(detail)?.[1] : undefined;
  return issueHasActiveRun(issue ?? "of the run");
}

// The part of a zod schema the API uses. zod itself is a dependency of the contract only.
type Schema<T> = {
  safeParse(value: unknown):
    | { success: true; data: T }
    | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } };
};

export function validate<T>(schema: Schema<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  throw new HttpError(400, {
    error: "validation failed",
    issues: result.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
  });
}

// Postgres does not store the character U+0000 in text or in jsonb, and jsonb refuses a lone UTF-16 surrogate.
// The parse removes U+0000 and puts U+FFFD in place of a lone surrogate, in each string value. A text column
// also stores U+FFFD for a lone surrogate. The keys stay as they are: the schemas drop a key that they do not name.
const NUL = /\u0000/g;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const storable = (_key: string, value: unknown) =>
  typeof value === "string" ? value.replace(NUL, "").replace(LONE_SURROGATE, "\uFFFD") : value;

// The JSON of a request body. Each route that reads a body reads it through this function.
export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text, storable);
  } catch {
    throw new HttpError(400, { error: "invalid JSON" });
  }
}

export async function readBody<T>(c: Context, schema: Schema<T>): Promise<T> {
  return validate(schema, parseJson(await c.req.text()));
}

export const now = () => new Date().toISOString();
