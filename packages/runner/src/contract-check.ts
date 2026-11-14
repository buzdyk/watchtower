import type { Client } from "@watchtower/contract";

// The longest wait for GET /health before a claim.
export const HEALTH_TIMEOUT_MS = 5_000;

// The contract version of the api and the digest of its runner package, as GET /health gives them. Null for each
// value that the api does not send.
export type ApiHealth = { contract: string | null; digest: string | null };

// A read of GET /health, for the check before a claim. The api reloads the contract after a checkout update, and the
// runner and the supervisor do not. Null when the api does not answer: the claim goes on with no check. A failed read
// logs the line of failed(err) once, and logs again only after a read that succeeds. Give it a client with no retries:
// the read must not wait while the api is down.
export function healthReader(
  client: Pick<Client, "health">,
  log: (line: string) => void,
  failed: (err: unknown) => string,
): () => Promise<ApiHealth | null> {
  let unread = false;
  return async () => {
    try {
      const { contract, digest } = await client.health({ timeoutMs: HEALTH_TIMEOUT_MS });
      unread = false;
      return { contract: contract ?? null, digest: digest ?? null };
    } catch (err) {
      if (!unread) log(failed(err));
      unread = true;
      return null;
    }
  };
}

// A read of the contract version of the api on GET /health, as healthReader. Null when the api does not answer or
// sends no version.
export function contractReader(
  client: Pick<Client, "health">,
  log: (line: string) => void,
  failed: (err: unknown) => string,
): () => Promise<string | null> {
  const read = healthReader(client, log, failed);
  return async () => (await read())?.contract ?? null;
}
