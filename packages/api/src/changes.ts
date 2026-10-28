import { type ChangeTopic, isChangeTopic } from "@watchtower/contract";
import pg from "pg";

// The channel of the trigger of each table (migration change_notify). The payload is the name of the table.
export const CHANGES_CHANNEL = "watchtower_changes";

// Opens a connection that listens on CHANGES_CHANNEL. It calls notify with the payload of each notification,
// and drop when the connection ends. close ends the connection, with no drop.
export type Listen = (handlers: { notify(payload: string): void; drop(err: Error): void }) => Promise<{ close(): Promise<void> }>;

// A client of the feed, for example a stream of GET /events. ready: the client must load all its data
// again, because the feed missed the changes while it had no connection. end: the feed closed.
export type ChangeSubscriber = { change(topic: ChangeTopic): void; ready(): void; end(): void };

export type ChangeFeedOptions = { retryMs?: number; maxRetryMs?: number; log?: (line: string) => void };

// One LISTEN connection for the process, and the subscribers it sends each change to. When the connection
// drops, the feed connects again, then sends ready to each subscriber.
export class ChangeFeed {
  private readonly subscribers = new Set<ChangeSubscriber>();
  private connection: { close(): Promise<void> } | undefined;
  private closed = false;
  private readonly retryMs: number;
  private readonly maxRetryMs: number;
  private readonly log: (line: string) => void;

  constructor(
    private readonly listen: Listen,
    { retryMs = 1000, maxRetryMs = 30_000, log = console.error }: ChangeFeedOptions = {},
  ) {
    this.retryMs = retryMs;
    this.maxRetryMs = maxRetryMs;
    this.log = log;
  }

  // The first connection. It throws when the api cannot listen, so the api does not start.
  start(): Promise<void> {
    return this.connect();
  }

  // True after close: the api shuts down.
  get isClosed(): boolean {
    return this.closed;
  }

  // A subscriber of a closed feed ends at once. Else a stream that connects during the shutdown never ends.
  subscribe(subscriber: ChangeSubscriber): () => void {
    if (this.closed) {
      subscriber.end();
      return () => {};
    }
    this.subscribers.add(subscriber);
    return () => this.subscribers.delete(subscriber);
  }

  // Ends the connection, and ends each subscriber.
  async close(): Promise<void> {
    this.closed = true;
    for (const subscriber of this.subscribers) subscriber.end();
    this.subscribers.clear();
    await this.connection?.close();
    this.connection = undefined;
  }

  private async connect(): Promise<void> {
    // A connection drops once: pg can emit an error and then an end for one drop.
    let gone = false;
    const connection = await this.listen({
      notify: (payload) => {
        if (gone || !isChangeTopic(payload)) return;
        for (const subscriber of this.subscribers) subscriber.change(payload);
      },
      drop: (err) => {
        if (gone) return;
        gone = true;
        if (this.connection === connection) this.connection = undefined;
        if (this.closed) return;
        this.log(`changes: the LISTEN connection dropped (${err.message}). Connecting again.`);
        void this.reconnect();
      },
    });
    if (this.closed || gone) {
      await connection.close();
      return;
    }
    this.connection = connection;
  }

  private async reconnect(): Promise<void> {
    for (let wait = this.retryMs; !this.closed; wait = Math.min(wait * 2, this.maxRetryMs)) {
      try {
        await this.connect();
        break;
      } catch (err) {
        this.log(`changes: cannot listen (${(err as Error).message}). Trying again in ${wait} ms.`);
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    }
    if (this.closed || !this.connection) return;
    for (const subscriber of this.subscribers) subscriber.ready();
  }
}

// A Listen on Postgres: its own connection, outside the pool of the store.
export function pgListen(url: string): Listen {
  return async ({ notify, drop }) => {
    const client = new pg.Client({ connectionString: url, keepAlive: true });
    // A failed connect rejects. An error that pg emits during the connect must not crash the process.
    const ignore = () => {};
    client.on("error", ignore);
    try {
      await client.connect();
      await client.query(`LISTEN ${CHANGES_CHANNEL}`);
    } catch (err) {
      await client.end().catch(ignore);
      throw err;
    }
    client.on("notification", (msg) => {
      if (msg.channel === CHANGES_CHANNEL && msg.payload) notify(msg.payload);
    });
    client.on("error", drop);
    client.on("end", () => drop(new Error("the connection ended")));
    return {
      close: async () => {
        client.removeAllListeners("end");
        client.removeListener("error", drop);
        await client.end().catch(ignore);
      },
    };
  };
}
