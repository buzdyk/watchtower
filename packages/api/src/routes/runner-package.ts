import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { RunnerPackageQuery } from "@watchtower/contract";
import { HttpError, validate } from "../http.ts";

// The directory where scripts/runner-package of the checkout of the api writes the package: .data/runner-package.
// Compose mounts the checkout at /app, so the api reads the package that make install of the checkout packed.
export const RUNNER_PACKAGE_DIR = fileURLToPath(new URL("../../../../.data/runner-package", import.meta.url));

// The newest package of the contract in the directory, with its digest and size, or null. scripts/runner-package
// writes <contract>.<digest>.tgz with a rename, then removes the other packages: between the two steps, the directory
// has two packages of the contract.
async function findPackage(dir: string, contract: string) {
  const names = await readdir(dir).catch(() => [] as string[]);
  const pattern = new RegExp(`^${contract}\\.([0-9a-f]{64})\\.tgz$`);
  let found: { path: string; digest: string; size: number; mtime: number } | null = null;
  for (const name of names) {
    const digest = pattern.exec(name)?.[1];
    if (!digest) continue;
    const path = join(dir, name);
    const s = await stat(path).catch(() => null);
    if (!s?.isFile()) continue;
    if (!found || s.mtimeMs > found.mtime) found = { path, digest, size: s.size, mtime: s.mtimeMs };
  }
  return found;
}

// The digest of the newest package of the contract in the directory, or null when the directory has none. GET /health
// gives it, so that the supervisor of a project devcontainer sees a new package with no token (ADR 0033, Runner
// package). It is the ETag of GET /runner-package.
export async function packageDigest(dir: string, contract: string): Promise<string | null> {
  return (await findPackage(dir, contract))?.digest ?? null;
}

// GET /runner-package?contract=<v>: the runner package of the contract version of the api, as gzip tar (ADR 0033,
// Runner package). The file <contract>.<digest>.tgz is the map from a contract version to a package. The ETag is the
// digest of the files of the package, as the file DIGEST of the package has it: watchtower start installs the package
// when the ETag is not the DIGEST of its current package. HEAD gives the same headers with no body. 404 for another
// contract, or when make install did not pack the package of this contract yet.
export function runnerPackageRoutes({ contract, dir = RUNNER_PACKAGE_DIR }: { contract: string; dir?: string }) {
  return new Hono().get("/", async (c) => {
    const query = validate(RunnerPackageQuery, c.req.query());
    if (query.contract !== contract) {
      throw new HttpError(404, { error: `the api serves only the package of its contract ${contract}` });
    }
    const found = await findPackage(dir, contract);
    if (found === null) {
      throw new HttpError(404, { error: `no package of contract ${contract}: run make install in the checkout of the api` });
    }
    const headers = {
      "content-type": "application/gzip",
      "content-length": String(found.size),
      "cache-control": "no-store",
      etag: `"${found.digest}"`,
    };
    // Hono runs the GET route for a HEAD request. The route does not open the file for a HEAD request.
    if (c.req.method === "HEAD") return new Response(null, { headers });
    const body = Readable.toWeb(createReadStream(found.path)) as ReadableStream;
    return new Response(body, { headers });
  });
}

// GET /runner-bin: the bin watchtower of the newest package of the contract of the api, in one call. scripts/runner-package
// writes it next to the package as <contract>.<digest>.watchtower. The ETag is the digest of the package, so a project
// can tell a bin of an older package. HEAD gives the same headers with no body. 404 when the api has no package of its
// contract, or no bin next to it: a pack from before the bin.
export function runnerBinRoutes({ contract, dir = RUNNER_PACKAGE_DIR }: { contract: string; dir?: string }) {
  return new Hono().get("/", async (c) => {
    const found = await findPackage(dir, contract);
    const path = found ? found.path.replace(/\.tgz$/, ".watchtower") : null;
    const s = path === null ? null : await stat(path).catch(() => null);
    if (found === null || path === null || !s?.isFile()) {
      throw new HttpError(404, { error: `no package of contract ${contract}: run make install in the checkout of the api` });
    }
    const headers = {
      "content-type": "text/x-shellscript",
      "content-length": String(s.size),
      "cache-control": "no-store",
      etag: `"${found.digest}"`,
    };
    if (c.req.method === "HEAD") return new Response(null, { headers });
    const body = Readable.toWeb(createReadStream(path)) as ReadableStream;
    return new Response(body, { headers });
  });
}
