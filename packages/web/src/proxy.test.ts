// @vitest-environment node
import { createServer as createHttpServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createServer, type ViteDevServer } from "vite";
import { afterEach, describe, expect, it } from "vitest";
import { apiProxy } from "../proxy.ts";
import { teamPath } from "./team.tsx";

const port = (server: Server) => (server.address() as AddressInfo).port;

// An api with one route, GET /events: a stream that sends ready and stays open. It answers 401 without the token.
async function fakeApi(token: string) {
  const seen: { auth: string | undefined; closed: Promise<void> }[] = [];
  const server = createHttpServer((req: IncomingMessage, res) => {
    let closed!: () => void;
    seen.push({ auth: req.headers.authorization, closed: new Promise<void>((resolve) => (closed = resolve)) });
    res.on("close", closed);
    if (req.url !== "/events") return void res.writeHead(404).end();
    if (req.headers.authorization !== `Bearer ${token}`) {
      return void res.writeHead(401, { "content-type": "application/json" }).end('{"error":"unauthorized"}');
    }
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    res.write("event: ready\ndata: {}\n\n");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  return { url: `http://127.0.0.1:${port(server)}`, seen };
}

async function web(target: string, token?: string): Promise<string> {
  const server = await createServer({
    configFile: false,
    logLevel: "silent",
    server: { host: "127.0.0.1", port: 0, proxy: apiProxy({ target, token }) },
  });
  await server.listen();
  vites.push(server);
  return `http://127.0.0.1:${port(server.httpServer as Server)}`;
}

const servers: Server[] = [];
const vites: ViteDevServer[] = [];
afterEach(async () => {
  await Promise.all(vites.splice(0).map((server) => server.close()));
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

describe("the proxy of /_api", () => {
  it("passes the stream of /events with the token, each event as it comes, and closes it with the browser", async () => {
    const api = await fakeApi("t");
    const base = await web(api.url, "t");
    const abort = new AbortController();
    // The browser sends no token, or a wrong one: the proxy sets its own.
    const res = await fetch(`${base}/_api/events`, { headers: { authorization: "Bearer wrong" }, signal: abort.signal });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    // The api has not ended the response: the event comes through before the end.
    expect((await reader.read()).value).toBe("event: ready\ndata: {}\n\n");
    expect(api.seen.map((s) => s.auth)).toEqual(["Bearer t"]);

    abort.abort();
    await api.seen[0]!.closed;
  });

  it("passes the 401 of the api when it has no token", async () => {
    const api = await fakeApi("t");
    const base = await web(api.url);
    const res = await fetch(`${base}/_api/events`);
    expect(res.status).toBe(401);
    expect(api.seen.map((s) => s.auth)).toEqual([undefined]);
  });

  it("takes no page of a team: no key is a prefix of a team path", () => {
    const keys = Object.keys(apiProxy({ target: "http://127.0.0.1:1" }));
    for (const team of ["API", "APIX", "WT"]) {
      for (const path of [teamPath(team, "/"), teamPath(team, "/watches/abc")]) {
        expect(keys.filter((key) => path.startsWith(key)), path).toEqual([]);
      }
    }
  });
});
