import pg from "pg";
import { storeLabel } from "./index.ts";

// The errors of a database that is not up yet. `depends_on` of compose applies only to `docker compose up`: on
// a restart by the restart policy, the api can start before Postgres accepts connections (WT-636).
// 57P03: the database system is starting up, or shutting down. The E codes come from the socket or the DNS
// of the container network.
const NOT_UP = new Set(["57P03", "ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT"]);

export function notUp(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === "string" && NOT_UP.has(code)) return true;
  // pg gives these messages when the server closes the socket before the startup completes, or does not
  // answer in connectionTimeoutMillis.
  return err instanceof Error && /^Connection terminated (unexpectedly|due to connection timeout)/.test(err.message);
}

export type WaitOptions = {
  timeoutMs?: number;
  intervalMs?: number;
  // Opens one connection, sends one query and closes it. The tests give a fake.
  check?: (url: string) => Promise<void>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
};

async function check(url: string): Promise<void> {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5_000 });
  try {
    await client.connect();
    await client.query("SELECT 1");
  } finally {
    await client.end().catch(() => {});
  }
}

// Waits until the store at `url` accepts connections. While the database is not up, it tries again each
// intervalMs, for at most timeoutMs. Another error, for example a wrong password, fails at once. The error
// names the store, never the user or the password.
export async function waitForStore(url: string, options: WaitOptions = {}): Promise<void> {
  const {
    timeoutMs = 60_000,
    intervalMs = 1_000,
    now = Date.now,
    sleep = (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    log = console.warn,
  } = options;
  const label = storeLabel(url);
  const deadline = now() + timeoutMs;
  for (let attempt = 1; ; attempt++) {
    try {
      await (options.check ?? check)(url);
      if (attempt > 1) log(`store: ${label} accepts connections`);
      return;
    } catch (err) {
      const message = err instanceof Error ? err.message || String((err as { code?: unknown }).code ?? err) : String(err);
      if (!notUp(err)) throw new Error(`store: cannot connect to ${label}: ${message}`, { cause: err });
      if (now() + intervalMs > deadline) {
        throw new Error(`store: ${label} did not accept connections in ${timeoutMs / 1000} s: ${message}`, { cause: err });
      }
      if (attempt === 1) log(`store: ${label} is not up (${message}), trying again for at most ${timeoutMs / 1000} s`);
      await sleep(intervalMs);
    }
  }
}
