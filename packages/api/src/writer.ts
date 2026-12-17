import type { Context, MiddlewareHandler } from "hono";
import { type Actor, type Via, WRITER_HEADERS } from "@watchtower/contract";
import { HttpError } from "./http.ts";

// Who sent a request, from WRITER_HEADERS (ADR 0040 has the table). The marker records who acted. It is not a lock.
export type Writer = { actor: "user" | "overseer"; via: Via; marked: boolean };

declare module "hono" {
  interface ContextVariableMap {
    writer: Writer;
  }
}

const USER: Writer = { actor: "user", via: null, marked: false };

const invalid = (path: string, message: string) => new HttpError(400, { error: "validation failed", issues: [{ path, message }] });

// The writer of the headers, or 400 for a header with a value that the table does not have.
export function readWriter(actor: string | undefined, onBehalf: string | undefined): Writer {
  if (actor === undefined && onBehalf === undefined) return USER;
  if (actor !== "overseer") throw invalid(WRITER_HEADERS.actor, `${WRITER_HEADERS.actor} takes only overseer`);
  if (onBehalf === undefined) return { actor: "overseer", via: "overseer", marked: true };
  if (onBehalf !== "user") throw invalid(WRITER_HEADERS.onBehalf, `${WRITER_HEADERS.onBehalf} takes only user`);
  return { actor: "user", via: "overseer", marked: true };
}

// Reads the headers into the request, on each request.
export const writerHeaders: MiddlewareHandler = async (c, next) => {
  c.set("writer", readWriter(c.req.header(WRITER_HEADERS.actor), c.req.header(WRITER_HEADERS.onBehalf)));
  await next();
};

// The writer of the request: the user when the middleware did not run, for example in a route test.
export const writerOf = (c: Context): Writer => c.get("writer") ?? USER;

// Who starts a watch or a chat: the body names the starter, the user without one. A start of the user takes the
// writer of the request, as Scope or Dev on a sighting does. Another starter (the runner, an agent) keeps its own
// name and has no via.
export function startedBy(body: Actor, writer: Writer): { startedBy: Actor; startedVia: Via } {
  return body === "user" ? { startedBy: writer.actor, startedVia: writer.via } : { startedBy: body, startedVia: null };
}
