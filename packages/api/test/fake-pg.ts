import { createServer, type Server } from "node:net";

// A Postgres ErrorResponse: S, C and M fields, as a server sends it in place of the startup reply.
function errorResponse(code: string, message: string): Buffer {
  const fields = Buffer.from(`SFATAL\0C${code}\0M${message}\0\0`);
  const head = Buffer.alloc(5);
  head.write("E", 0);
  head.writeInt32BE(fields.length + 4, 1);
  return Buffer.concat([head, fields]);
}

// AuthenticationOk (R, 0) and ReadyForQuery (Z, idle): the startup completes with no password.
const startupOk = Buffer.concat([
  Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0]),
  Buffer.from([0x5a, 0, 0, 0, 5, 0x49]),
]);

// How the server answers a connection:
// - { code, message }: it answers the startup with the error `code` and closes the connection, as Postgres
//   does while it starts up (57P03).
// - "silent": it accepts the connection and never sends data.
// - "closeOnQuery": it completes the startup, then closes the socket when the query arrives, as a database
//   that stops during the query.
// - { startupOkAfterMs }: it completes the startup after `startupOkAfterMs`, then never answers the query.
export type FakePgMode = { code: string; message: string } | { startupOkAfterMs: number } | "silent" | "closeOnQuery";

// A TCP server on 127.0.0.1 that answers each connection as `mode` says. Settles to the server, its port on
// 127.0.0.1 and the count of connections.
export async function fakePg(mode: FakePgMode): Promise<{ server: Server; port: number; connects: () => number }> {
  let count = 0;
  const server = createServer((socket) => {
    count++;
    socket.on("error", () => {});
    if (mode === "silent") return;
    if (mode === "closeOnQuery") {
      socket.once("data", () => {
        socket.write(startupOk);
        socket.once("data", () => socket.destroy());
      });
      return;
    }
    if ("startupOkAfterMs" in mode) {
      const { startupOkAfterMs } = mode;
      socket.once("data", () => {
        const timer = setTimeout(() => socket.write(startupOk), startupOkAfterMs);
        socket.once("close", () => clearTimeout(timer));
      });
      return;
    }
    socket.once("data", () => socket.end(errorResponse(mode.code, mode.message)));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fakePg: no port");
  return { server, port: address.port, connects: () => count };
}
