import { ApiRequestError, ApiTimeoutError, type RequestOptions } from "@watchtower/contract";

// The timeout of each try of a post. A try with no answer in this time is tried again.
export const POST_TIMEOUT_MS = 5_000;
// The waits between the tries of a post: 3 tries take at most 18 s, inside ACTIVITY_FLUSH_MS.
export const POST_WAITS_MS = [1_000, 2_000];

// True for an error of a call that the api did not answer: no connection, a timeout, or a proxy with no api.
export function noAnswer(err: unknown): boolean {
  if (err instanceof ApiTimeoutError) return true;
  if (err instanceof ApiRequestError) return [502, 503, 504].includes(err.status);
  return err instanceof TypeError && /fetch failed|network|ECONNREFUSED|ECONNRESET|socket/i.test(`${err.message} ${String(err.cause ?? "")}`);
}

// Sends a post of the run, such as an activity or a chat message, with a timeout on each try. When the api does
// not answer, the post is tried again after each wait of POST_WAITS_MS. An answer with an error, or no answer on
// the last try, rejects with its error: the caller logs it and drops the post. A post that the api wrote but did
// not answer can show twice: a duplicate row is better than a gap with no sign.
export async function retryPost<T>(post: (options: RequestOptions) => Promise<T>): Promise<T> {
  for (let tries = 0; ; tries += 1) {
    try {
      return await post({ timeoutMs: POST_TIMEOUT_MS });
    } catch (err) {
      const wait = POST_WAITS_MS[tries];
      if (wait === undefined || !noAnswer(err)) throw err;
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
}
