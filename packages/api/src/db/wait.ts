import pg from "pg";
import { storeLabel } from "./index.ts";

// The errors of a database that is not up yet. On a restart by the restart policy, the api can start before
// Postgres accepts connections (WT-636).
// 57P03: the database system is starting up, or shutting down. The E codes come from the socket or the DNS
// of the container network. EHOSTUNREACH comes after some seconds when no live host has the address.
const NOT_UP = new Set([
  "57P03",
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
]);

export function notUp(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === "string" && NOT_UP.has(code)) return true;
  // pg gives these errors with no code. "Connection terminated unexpectedly": the server closes the socket.
  // "timeout expired": the server does not complete the startup in connectionTimeoutMillis.
  // "Query read timeout": the server does not answer SELECT 1 in query_timeout.
  return err instanceof Error && /^(Connection terminated unexpectedly|timeout expired|Query read timeout)$/.test(err.message);
}

export type WaitOptions = {
  timeoutMs?: number;
  intervalMs?: number;
  // The longest time of one try. A try never goes past the end of timeoutMs.
  tryTimeoutMs?: number;
  // Opens one connection, sends one query and closes it, in at most timeoutMs.
  check?: (url: string, timeoutMs: number) => Promise<void>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
};

async function check(url: string, timeoutMs: number): Promise<void> {
  // The connect and the query share one end time, so the try ends in timeoutMs. The timeout of the query is the
  // time that the connect leaves, and at least 1 ms, because pg reads 0 as no timeout.
  const end = Date.now() + timeoutMs;
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: timeoutMs });
  // When the socket closes during the query, pg rejects the query and also emits 'error'. Without a listener,
  // the 'error' event stops the process.
  client.on("error", () => {});
  try {
    await client.connect();
    // pg reads query_timeout from the query config. The types of pg do not have the field.
    const query: pg.QueryConfig & { query_timeout: number } = { text: "SELECT 1", query_timeout: Math.max(1, end - Date.now()) };
    await client.query(query);
  } finally {
    await client.end().catch(() => {});
  }
}

// Waits until the store at `url` accepts connections. While the database is not up, it tries again each
// intervalMs, for at most timeoutMs. Another error, for example a wrong password, fails at once. The label of
// the store never has the user or the password. The message of the server can name the user.
export async function waitForStore(url: string, options: WaitOptions = {}): Promise<void> {
  const {
    timeoutMs = 60_000,
    intervalMs = 1_000,
    tryTimeoutMs = 5_000,
    now = Date.now,
    sleep = (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    log = console.warn,
  } = options;
  const label = storeLabel(url);
  const deadline = now() + timeoutMs;
  for (let attempt = 1; ; attempt++) {
    try {
      // A try ends by the deadline. Its timeout is at least 1 ms, because pg reads 0 as no timeout.
      await (options.check ?? check)(url, Math.max(1, Math.min(tryTimeoutMs, deadline - now())));
      if (attempt > 1) log(`store: ${label} accepts connections`);
      return;
    } catch (err) {
      const message = err instanceof Error ? err.message || String((err as { code?: unknown }).code ?? err) : String(err);
      if (!notUp(err)) throw new Error(`store: cannot connect to ${label}: ${message}`, { cause: err });
      // The sleep ends before the deadline, so the next try has time.
      if (now() + intervalMs >= deadline) {
        throw new Error(`store: ${label} did not accept connections in ${timeoutMs / 1000} s: ${message}`, { cause: err });
      }
      if (attempt === 1) log(`store: ${label} is not up (${message}), trying again for at most ${timeoutMs / 1000} s`);
      await sleep(intervalMs);
    }
  }
}
