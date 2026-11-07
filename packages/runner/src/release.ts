import { ApiRequestError, type Client, type PutRelease, type Release } from "@watchtower/contract";
import { retryPost } from "./post.ts";

// Reports the end of the release of a release ops run (ADR 0023). Call it before the update that ends the run:
// that write fails a running release, and a PUT after it gets 409. Each try has a timeout, and the api answers a
// retry of a PUT that it wrote with 200. A 409 is final: the release already ended, so the result is null.
export async function reportRelease(client: Client, runId: string, body: PutRelease): Promise<Release | null> {
  try {
    return await retryPost((o) => client.releases.finish(runId, body, o));
  } catch (err) {
    if (err instanceof ApiRequestError && err.status === 409) return null;
    throw err;
  }
}
