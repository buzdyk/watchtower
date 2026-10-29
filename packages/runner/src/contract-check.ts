import type { Client } from "@watchtower/contract";

// The longest wait for GET /health before a claim.
export const HEALTH_TIMEOUT_MS = 5_000;

// A read of the contract version of the api on GET /health, for the check before a claim. The api reloads the
// contract after a checkout update, and the runner and the supervisor do not. Null when the api does not
// answer or sends no version: the claim goes on with no check. A failed read logs the line of failed(err)
// once, and logs again only after a read that succeeds. Give it a client with no retries: the read must not
// wait while the api is down.
export function contractReader(
  client: Pick<Client, "health">,
  log: (line: string) => void,
  failed: (err: unknown) => string,
): () => Promise<string | null> {
  let unread = false;
  return async () => {
    try {
      const { contract } = await client.health({ timeoutMs: HEALTH_TIMEOUT_MS });
      unread = false;
      return contract ?? null;
    } catch (err) {
      if (!unread) log(failed(err));
      unread = true;
      return null;
    }
  };
}
