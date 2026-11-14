import { ApiTimeoutError, UnreadableBodyError } from "@watchtower/contract";

// The text of a start whose outcome the page does not know, or null for a start that failed. The place is the page
// of the nav that lists the watch.
export function unknownStartText(err: unknown, place: "Chats" | "Watches"): string | null {
  if (err instanceof ApiTimeoutError)
    return `The API did not answer in ${err.timeoutMs / 1000} s, so the page does not know if it started the watch. Look in ${place} before you start it again.`;
  // A 2xx is a start: only the body of the answer is not readable.
  if (err instanceof UnreadableBodyError)
    return `The API answered ${err.status}: it started the watch. The page cannot read the body of the answer: look in ${place} for the watch.`;
  // The client parses only the body of a 2xx, so a ZodError is a start whose body does not agree with the schema.
  // The web package has no zod import: the name identifies the error.
  if (err instanceof Error && err.name === "ZodError")
    return `The API started the watch. The page cannot read the body of the answer: look in ${place} for the watch.`;
  return null;
}
