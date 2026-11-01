import { createServer, type Server } from "node:net";

// A Postgres ErrorResponse: S, C and M fields, as a server sends it in place of the startup reply.
function errorResponse(code: string, message: string): Buffer {
  const fields = Buffer.from(`SFATAL\0C${code}\0M${message}\0\0`);
  const head = Buffer.alloc(5);
  head.write("E", 0);
  head.writeInt32BE(fields.length + 4, 1);
  return Buffer.concat([head, fields]);
}

// A TCP server that answers each startup with the error `code` and closes the connection, as Postgres does
// while it starts up (57P03). Settles to the server and its port on 127.0.0.1.
export async function fakePg(code: string, message: string): Promise<{ server: Server; port: number; connects: () => number }> {
  let count = 0;
  const server = createServer((socket) => {
    count++;
    socket.once("data", () => socket.end(errorResponse(code, message)));
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fakePg: no port");
  return { server, port: address.port, connects: () => count };
}
