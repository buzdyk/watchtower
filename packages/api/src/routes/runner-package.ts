import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { RunnerPackageQuery } from "@watchtower/contract";
import { HttpError, validate } from "../http.ts";

// The directory where scripts/runner-package of the checkout of the api writes the package: .data/runner-package.
// Compose mounts the checkout at /app, so the api reads the package that make install of the checkout packed.
export const RUNNER_PACKAGE_DIR = fileURLToPath(new URL("../../../../.data/runner-package", import.meta.url));

// GET /runner-package?contract=<v>: the runner package of the contract version of the api, as gzip tar (ADR 0033,
// Runner package). The file <contract>.tgz is the map from a contract version to a package. A project devcontainer
// gets it over the shared network with WATCHTOWER_TOKEN: watchtower install <contract>. 404 for another contract, or
// when make install did not pack the package of this contract yet.
export function runnerPackageRoutes({ contract, dir = RUNNER_PACKAGE_DIR }: { contract: string; dir?: string }) {
  return new Hono().get("/", async (c) => {
    const query = validate(RunnerPackageQuery, c.req.query());
    if (query.contract !== contract) {
      throw new HttpError(404, { error: `the api serves only the package of its contract ${contract}` });
    }
    const path = join(dir, `${contract}.tgz`);
    const size = await stat(path).then(
      (s) => (s.isFile() ? s.size : null),
      () => null,
    );
    if (size === null) {
      throw new HttpError(404, { error: `no package of contract ${contract}: run make install in the checkout of the api` });
    }
    const body = Readable.toWeb(createReadStream(path)) as ReadableStream;
    return new Response(body, {
      headers: { "content-type": "application/gzip", "content-length": String(size), "cache-control": "no-store" },
    });
  });
}
