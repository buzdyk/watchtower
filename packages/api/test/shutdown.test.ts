import { Agent, get, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { describe, expect, it } from "vitest";
import { closeServer } from "../src/shutdown.ts";
import { setup, TOKEN } from "./helpers.ts";

// A GET /events on a kept-alive socket. It resolves when the stream sent its first event.
function openEvents(port: number, agent: Agent) {
  return new Promise<IncomingMessage>((resolve, reject) => {
    const req = get({ port, path: "/events", agent, headers: { authorization: `Bearer ${TOKEN}` } }, (res) => {
      res.once("data", () => resolve(res));
    });
    req.on("error", reject);
  });
}

describe("closeServer", () => {
  // Node keeps an idle socket open for 5 s: without the close of the idle sockets, the server waits for it.
  it("closes the server at once when an /events stream is open on a kept-alive socket", async () => {
    const { app, changes } = await setup();
    const server = serve({ fetch: app.fetch, port: 0 }) as Server;
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    const agent = new Agent({ keepAlive: true });
    try {
      const res = await openEvents((server.address() as AddressInfo).port, agent);
      const ended = new Promise<void>((resolve) => res.on("end", () => resolve()).resume());
      const start = Date.now();
      await closeServer(server, changes);
      expect(Date.now() - start).toBeLessThan(1000);
      await ended;
    } finally {
      agent.destroy();
      server.closeAllConnections();
    }
  });
});
