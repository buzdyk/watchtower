import { ApiRequestError } from "@watchtower/contract";

// The text of a failed call. A 400 names the problem in its issues, for example "repo: Invalid string".
export function errorText(err: unknown): string {
  if (err instanceof ApiRequestError && err.body?.issues?.length) {
    return err.body.issues.map((i) => `${i.path}: ${i.message}`).join("; ");
  }
  return err instanceof Error ? err.message : String(err);
}
