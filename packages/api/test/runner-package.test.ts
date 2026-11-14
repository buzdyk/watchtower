import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CONTRACT_VERSION } from "@watchtower/contract/version";
import { setup, TOKEN } from "./helpers.ts";

// WT-794: the api serves the runner package of its own contract (ADR 0033, Runner package).
describe("GET /runner-package", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  async function withPackage(bytes: Buffer | null) {
    const dir = await mkdtemp(join(tmpdir(), "runner-package-"));
    dirs.push(dir);
    if (bytes) await writeFile(join(dir, `${CONTRACT_VERSION}.tgz`), bytes);
    const ctx = await setup({ runnerPackageDir: dir });
    const get = (query: string, token: string | null = TOKEN) =>
      ctx.app.request(`/runner-package${query}`, { headers: token === null ? {} : { authorization: `Bearer ${token}` } });
    return { ...ctx, get };
  }

  it("serves the package of the contract of the api as gzip", async () => {
    const bytes = Buffer.from([0x1f, 0x8b, 8, 0, 1, 2, 3]);
    const { get } = await withPackage(bytes);
    const res = await get(`?contract=${CONTRACT_VERSION}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/gzip");
    expect(res.headers.get("content-length")).toBe(String(bytes.length));
    expect(Buffer.from(await res.arrayBuffer())).toEqual(bytes);
  });

  it("gives 404 for another contract, and 400 for a query with no contract or a contract that is not 64 hex", async () => {
    const { get } = await withPackage(Buffer.from("x"));
    const other = await get(`?contract=${"0".repeat(64)}`);
    expect(other.status).toBe(404);
    expect(await other.json()).toEqual({ error: `the api serves only the package of its contract ${CONTRACT_VERSION}` });
    expect((await get("")).status).toBe(400);
    expect((await get(`?contract=${CONTRACT_VERSION.toUpperCase()}`)).status).toBe(400);
    expect((await get(`?contract=${CONTRACT_VERSION.slice(1)}`)).status).toBe(400);
  });

  it("gives 404 when make install did not pack the package of the contract", async () => {
    const { get } = await withPackage(null);
    const res = await get(`?contract=${CONTRACT_VERSION}`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: `no package of contract ${CONTRACT_VERSION}: run make install in the checkout of the api` });
  });

  it("needs the token", async () => {
    const { get } = await withPackage(Buffer.from("x"));
    expect((await get(`?contract=${CONTRACT_VERSION}`, null)).status).toBe(401);
  });
});
