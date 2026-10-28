// The browser server of the watchtower-browser service. It launches Chromium itself, so a client
// cannot drop the flag that makes http://watchtower-web:4800 a secure context.
// The headless shell of Playwright ignores that flag, so the server runs the full Chromium.
const http = require("http");
const net = require("net");
const { chromium } = require("playwright");

const APP_ORIGIN = "http://watchtower-web:4800";
const PORT = 3000;
// The Playwright server listens here, inside the container only.
const INNER_PORT = 3001;

async function main() {
  const server = await chromium.launchServer({
    channel: "chromium",
    host: "127.0.0.1",
    port: INNER_PORT,
    wsPath: "/",
    args: [`--unsafely-treat-insecure-origin-as-secure=${APP_ORIGIN}`],
  });

  // The front on port 3000 passes connections through to the Playwright server. That server
  // accepts a client of any browser, so the front refuses a client whose x-playwright-browser
  // is not chromium.
  const front = http.createServer((req, res) => {
    res.writeHead(426, { "content-type": "text/plain" });
    res.end("Connect with chromium.connect.\n");
  });
  front.on("upgrade", (req, socket, head) => {
    const browser = req.headers["x-playwright-browser"];
    if (browser !== undefined && browser !== "chromium") {
      socket.end(
        "HTTP/1.1 400 Bad Request\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n" +
          `This server serves only chromium, not ${browser}.\n`,
      );
      return;
    }
    const inner = net.connect(INNER_PORT, "127.0.0.1", () => {
      const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      }
      inner.write(lines.join("\r\n") + "\r\n\r\n");
      inner.write(head);
      socket.pipe(inner).pipe(socket);
    });
    inner.on("error", () => socket.destroy());
    socket.on("error", () => inner.destroy());
  });
  front.listen(PORT, "0.0.0.0", () => console.log(`Listening on ws://0.0.0.0:${PORT}/`));

  // If Chromium stops, exit 1, so that compose restarts the service. A stop on a signal exits 0.
  let stopping = false;
  server.on("close", () => process.exit(stopping ? 0 : 1));
  const close = () => {
    stopping = true;
    server.close();
  };
  process.on("SIGTERM", close);
  process.on("SIGINT", close);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
