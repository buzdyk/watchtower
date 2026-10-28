import type { Server } from "node:http";
import type { ChangeFeed } from "./changes.ts";

// server.close closes the idle sockets, but the socket of an open /events stream is not idle. When the
// stream ends, the client can send a new request on the kept-alive socket. That request is the last one
// on its socket. The listener goes first, because Hono can send the response in its own listener.
export function closeServer(server: Server, changes: ChangeFeed): Promise<void> {
  server.prependListener("request", (_req, res) => res.setHeader("connection", "close"));
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  // The close of the feed ends each open /events stream. Then the sockets of the streams are idle.
  void changes.close().then(() => setImmediate(() => server.closeIdleConnections()));
  return closed;
}
