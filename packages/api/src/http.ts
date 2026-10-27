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

// Postgres does not store the character U+0000 in text or in jsonb, so the parse removes it from each string
// and from each key.
const NUL = /\u0000/g;
function withoutNul(_key: string, value: unknown): unknown {
  if (typeof value === "string") return value.replace(NUL, "");
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  if (!Object.keys(value).some((k) => k.includes("\u0000"))) return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k.replace(NUL, ""), v]));
}

// The JSON of a request body. Each route that reads a body reads it through this function.
export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text, withoutNul);
  } catch {
    throw new HttpError(400, { error: "invalid JSON" });
  }
}

export async function readBody<T>(c: Context, schema: Schema<T>): Promise<T> {
  return validate(schema, parseJson(await c.req.text()));
}

export const now = () => new Date().toISOString();
