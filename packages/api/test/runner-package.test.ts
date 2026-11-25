import { createReadStream } from "node:fs";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CONTRACT_VERSION } from "@watchtower/contract/version";
import { setup, TOKEN } from "./helpers.ts";

// createReadStream as it is, with a record of its calls: a HEAD request opens no file.
vi.mock("node:fs", async (actual) => {
  const fs = await actual<typeof import("node:fs")>();
  return { ...fs, createReadStream: vi.fn(fs.createReadStream) };
});

// A time after the mtime of each package of a test: a decoy with it is the newest file of the directory.
const FUTURE = new Date(Date.now() + 3_600_000);

// The api serves the runner package of its own contract (ADR 0033, Runner package).
describe("GET /runner-package", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  const DIGEST = "d".repeat(64);

  async function withPackage(bytes: Buffer | null, digest = DIGEST) {
    const dir = await mkdtemp(join(tmpdir(), "runner-package-"));
    dirs.push(dir);
    if (bytes) await writeFile(join(dir, `${CONTRACT_VERSION}.${digest}.tgz`), bytes);
    const ctx = await setup({ runnerPackageDir: dir });
    const get = (query: string, token: string | null = TOKEN, method = "GET") =>
      ctx.app.request(`/runner-package${query}`, {
        method,
        headers: token === null ? {} : { authorization: `Bearer ${token}` },
      });
    return { ...ctx, dir, get };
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

  // watchtower start compares the ETag with the DIGEST of the current package: a new digest with the same contract is
  // a new package to install.
  it("gives the digest of the file name of the package as its ETag, on GET and on HEAD", async () => {
    const bytes = Buffer.from([0x1f, 0x8b, 8, 0, 1, 2, 3]);
    const { get } = await withPackage(bytes);
    const res = await get(`?contract=${CONTRACT_VERSION}`);
    expect(res.headers.get("etag")).toBe(`"${DIGEST}"`);
    const head = await get(`?contract=${CONTRACT_VERSION}`, TOKEN, "HEAD");
    expect(head.status).toBe(200);
    expect(head.headers.get("etag")).toBe(`"${DIGEST}"`);
    expect(head.headers.get("content-length")).toBe(String(bytes.length));
    expect(head.body).toBeNull();
  });

  it("opens the file of the package on GET, and not on HEAD", async () => {
    const { dir, get } = await withPackage(Buffer.from("x"));
    vi.mocked(createReadStream).mockClear();
    await (await get(`?contract=${CONTRACT_VERSION}`, TOKEN, "HEAD")).arrayBuffer();
    expect(createReadStream).not.toHaveBeenCalled();
    await (await get(`?contract=${CONTRACT_VERSION}`)).arrayBuffer();
    expect(createReadStream).toHaveBeenCalledWith(join(dir, `${CONTRACT_VERSION}.${DIGEST}.tgz`));
  });

  it("serves the newest package of the contract when the directory has two, and no file of another name", async () => {
    const { dir, get } = await withPackage(Buffer.from("old"));
    const newer = "e".repeat(64);
    await writeFile(join(dir, `${CONTRACT_VERSION}.${newer}.tgz`), "new");
    await utimes(join(dir, `${CONTRACT_VERSION}.${DIGEST}.tgz`), new Date(1_000_000), new Date(1_000_000));
    // The decoys are newer than each package, so only their names keep them out.
    for (const [name, text] of [
      [`${CONTRACT_VERSION}.tgz`, "no digest"],
      [`${CONTRACT_VERSION}.${"f".repeat(64)}.tgz.tmp`, "not a package"],
      [`x${CONTRACT_VERSION}.${"f".repeat(64)}.tgz`, "not a package"],
    ]) {
      await writeFile(join(dir, name!), text!);
      await utimes(join(dir, name!), FUTURE, FUTURE);
    }
    const res = await get(`?contract=${CONTRACT_VERSION}`);
    expect(res.headers.get("etag")).toBe(`"${newer}"`);
    expect(await res.text()).toBe("new");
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

  // The supervisor of a project devcontainer reads the digest on GET /health, with no token, and installs the package
  // of the api when the digest is not the DIGEST of its own package.
  it("gives the digest of the newest package of the contract on GET /health, with no token", async () => {
    const { dir, call } = await withPackage(Buffer.from("old"));
    await utimes(join(dir, `${CONTRACT_VERSION}.${DIGEST}.tgz`), new Date(1_000_000), new Date(1_000_000));
    const newer = "e".repeat(64);
    await writeFile(join(dir, `${CONTRACT_VERSION}.${newer}.tgz`), "new");
    await writeFile(join(dir, `${"0".repeat(64)}.${"f".repeat(64)}.tgz`), "of another contract");
    await utimes(join(dir, `${"0".repeat(64)}.${"f".repeat(64)}.tgz`), FUTURE, FUTURE);
    expect(await call("GET", "/health", undefined, null)).toEqual({ status: 200, body: { ok: true, contract: CONTRACT_VERSION, digest: newer } });
  });

  it("gives no digest on GET /health when the api has no package of its contract", async () => {
    const { dir, call } = await withPackage(null);
    await writeFile(join(dir, `${"0".repeat(64)}.${"f".repeat(64)}.tgz`), "of another contract");
    expect(await call("GET", "/health", undefined, null)).toEqual({ status: 200, body: { ok: true, contract: CONTRACT_VERSION } });
  });
});

// The bin watchtower of the current package in one call: a project gets the runner only through the api.
describe("GET /runner-bin", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  const DIGEST = "d".repeat(64);
  const BIN = "#!/bin/sh\necho watchtower\n";
  const MISSING = { error: `no package of contract ${CONTRACT_VERSION}: run make install in the checkout of the api` };

  async function withPackage({ pkg = true, bin = true as string | boolean } = {}) {
    const dir = await mkdtemp(join(tmpdir(), "runner-bin-"));
    dirs.push(dir);
    if (pkg) await writeFile(join(dir, `${CONTRACT_VERSION}.${DIGEST}.tgz`), "package");
    if (bin) await writeFile(join(dir, `${CONTRACT_VERSION}.${DIGEST}.watchtower`), bin === true ? BIN : bin, { mode: 0o755 });
    const ctx = await setup({ runnerPackageDir: dir });
    const get = (token: string | null = TOKEN, method = "GET") =>
      ctx.app.request("/runner-bin", { method, headers: token === null ? {} : { authorization: `Bearer ${token}` } });
    return { ...ctx, dir, get };
  }

  it("serves the bin of the package of the contract of the api, with the digest of the package as its ETag", async () => {
    const { get } = await withPackage();
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/x-shellscript");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("etag")).toBe(`"${DIGEST}"`);
    expect(res.headers.get("content-length")).toBe(String(Buffer.byteLength(BIN)));
    expect(await res.text()).toBe(BIN);
  });

  it("gives the same headers on HEAD, with no body, and opens no file", async () => {
    const { get } = await withPackage();
    vi.mocked(createReadStream).mockClear();
    const head = await get(TOKEN, "HEAD");
    expect(head.status).toBe(200);
    expect(head.headers.get("content-type")).toBe("text/x-shellscript");
    expect(head.headers.get("cache-control")).toBe("no-store");
    expect(head.headers.get("etag")).toBe(`"${DIGEST}"`);
    expect(head.headers.get("content-length")).toBe(String(Buffer.byteLength(BIN)));
    expect(head.body).toBeNull();
    expect(createReadStream).not.toHaveBeenCalled();
  });

  it("serves the bin of the newest package of the contract when the directory has two", async () => {
    const { dir, get } = await withPackage({ bin: "old" });
    await utimes(join(dir, `${CONTRACT_VERSION}.${DIGEST}.tgz`), new Date(1_000_000), new Date(1_000_000));
    const newer = "e".repeat(64);
    await writeFile(join(dir, `${CONTRACT_VERSION}.${newer}.tgz`), "package");
    await writeFile(join(dir, `${CONTRACT_VERSION}.${newer}.watchtower`), "new");
    const res = await get();
    expect(res.headers.get("etag")).toBe(`"${newer}"`);
    expect(await res.text()).toBe("new");
  });

  it("gives 404 when the api has no package of its contract, also with a bin of another contract", async () => {
    const { dir, get } = await withPackage({ pkg: false, bin: false });
    await writeFile(join(dir, `${"0".repeat(64)}.${DIGEST}.tgz`), "of another contract");
    await writeFile(join(dir, `${"0".repeat(64)}.${DIGEST}.watchtower`), "of another contract");
    const res = await get();
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual(MISSING);
    expect((await get(TOKEN, "HEAD")).status).toBe(404);
  });

  // A pack from before GET /runner-bin wrote no bin next to the package.
  it("gives 404 when the package of the contract has no bin next to it", async () => {
    const { get } = await withPackage({ bin: false });
    const res = await get();
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual(MISSING);
  });

  it("needs the token", async () => {
    const { get } = await withPackage();
    expect((await get(null)).status).toBe(401);
    expect((await get("wrong")).status).toBe(401);
  });
});
