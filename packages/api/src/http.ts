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

// Postgres does not store the character U+0000 in text or in jsonb, and jsonb refuses a lone UTF-16 surrogate.
// The parse removes U+0000 and puts U+FFFD in place of a lone surrogate, in each string and in each key. A text
// column also stores U+FFFD for a lone surrogate.
const NUL = /\u0000/g;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const clean = (text: string) => text.replace(NUL, "").replace(LONE_SURROGATE, "\uFFFD");
function storable(_key: string, value: unknown): unknown {
  if (typeof value === "string") return clean(value);
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  if (Object.keys(value).every((k) => clean(k) === k)) return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [clean(k), v]));
}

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
