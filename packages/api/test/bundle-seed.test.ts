import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type Bundle, type Client, createBundleWriter } from "@watchtower/contract";
import { readSeedSource, SEED_FILE, seedBundle, seedLine, waitForApi } from "../src/bundle-seed.ts";
import { STARTER_DIR } from "../src/starter-bundle.ts";
import { setup, TOKEN } from "./helpers.ts";

const files = [
  { path: "docs/skills/adr/SKILL.md", content: "# ADR\n", executable: false },
  { path: "scripts/prose-lint", content: "#!/bin/sh\n", executable: true },
];

// A bundle writer on the app.
const writerOf = (app: Awaited<ReturnType<typeof setup>>["app"]) =>
  createBundleWriter({
    baseUrl: "http://watchtower.test",
    token: TOKEN,
    fetch: ((input: RequestInfo | URL, init?: RequestInit) =>
      Promise.resolve(app.request(input instanceof Request ? input : String(input), init))) as typeof fetch,
  });

describe("bundle:seed", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const tempDir = () => {
    const dir = mkdtempSync(join(tmpdir(), "bundle-seed-"));
    dirs.push(dir);
    return dir;
  };

  // The source of a seed: the export file gives it (bundle-export.test.ts).
  const SOURCE = { from: ".bundles/wt.json, version 2 of bundle wt", files };
  const read = () => SOURCE;

  // A checkout with a starter bundle of the files, and no export file. A plain directory, not a git checkout: a git
  // command fails in it.
  const starterTop = () => {
    const dir = realpathSync(tempDir());
    for (const file of files) {
      const path = join(dir, STARTER_DIR, file.path);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, file.content, { mode: file.executable ? 0o755 : 0o644 });
    }
    return dir;
  };
  // Writes the export file of the checkout: a version of one file.
  const exportFile = (top: string, path = join(top, SEED_FILE)) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ id: "v2", bundle: "wt", number: 2, note: "second", createdAt: "2026-12-01T00:00:00.000Z", files: [files[0]] }));
  };
  const STARTER = { from: "the starter bundle (bundles/starter/)", files };

  it("the export file wins over the starter bundle, at .bundles/wt.json and at BUNDLE_SEED_FILE", () => {
    const top = starterTop();
    exportFile(top);
    for (const file of [undefined, ""]) expect(readSeedSource(top, file)).toEqual({ from: ".bundles/wt.json, version 2 of bundle wt", files: [files[0]] });
    exportFile(top, join(top, "other.json"));
    expect(readSeedSource(top, "other.json")).toEqual({ from: "other.json, version 2 of bundle wt", files: [files[0]] });
  });

  it("with BUNDLE_SEED_FILE, fails when the file does not exist, also with a starter bundle", () => {
    const top = starterTop();
    expect(() => readSeedSource(top, "/typo.json")).toThrow("/typo.json does not exist");
    expect(() => readSeedSource(top, SEED_FILE)).toThrow(`${join(top, SEED_FILE)} does not exist`);
  });

  it("with no export file, the source is the starter bundle, and it runs no git", () => {
    const top = starterTop();
    for (const file of [undefined, ""]) expect(readSeedSource(top, file)).toEqual(STARTER);
  });

  it("with no export file, writes version 1 from the starter bundle with a note that names it, also for a bundle wt with no version", async () => {
    const top = starterTop();
    for (const before of ["no bundle", "a bundle with no version"]) {
      const { client, app } = await setup();
      const writer = writerOf(app);
      if (before !== "no bundle") await writer.create({ name: "wt" });
      expect(await seedBundle({ client, writer, read: () => readSeedSource(top, undefined) })).toBe("seeded");
      const version = await client.teams.bundle("WT");
      expect(version).toMatchObject({ bundle: "wt", number: 1, note: "Seed from the starter bundle (bundles/starter/)" });
      expect(version.files).toEqual(files);
    }
  });

  it("with no export file and no starter bundle, fails with the path, and creates no bundle", async () => {
    const { client, app } = await setup();
    const top = realpathSync(tempDir());
    await expect(seedBundle({ client, writer: writerOf(app), read: () => readSeedSource(top, undefined) })).rejects.toThrow(
      `${join(top, STARTER_DIR)} is not a directory: the starter bundle is missing (ENOENT)`,
    );
    expect(await client.bundles.list()).toEqual([]);
  });

  it.each([
    ["seeded", SOURCE, "bundle: wt version 1 from .bundles/wt.json, version 2 of bundle wt"],
    ["seeded", STARTER, "bundle: wt version 1 from the starter bundle (bundles/starter/)"],
    ["exists", null, "bundle: wt is in the store, no seed"],
  ] as const)("prints the line of a %s seed", (result, source, line) => {
    expect(seedLine(result, source)).toBe(line);
  });

  it("writes bundle wt version 1 and sets it as the bundle of WT; a second seed does nothing", async () => {
    const { client, app } = await setup();
    const writer = writerOf(app);
    const seed = () => seedBundle({ client, writer, read });
    expect(await seed()).toBe("seeded");
    const version = await client.teams.bundle("WT");
    expect(version).toMatchObject({ bundle: "wt", number: 1, note: `Seed from ${SOURCE.from}` });
    expect(version.files).toEqual(files);
    expect(version.files.filter((f) => f.executable).map((f) => f.path)).toEqual(["scripts/prose-lint"]);
    expect(await seed()).toBe("exists");
    expect(await client.bundles.versions("wt")).toHaveLength(1);
  });

  it("finishes a bundle wt with no version, and leaves a bundle wt with a version as it is", async () => {
    const { client, app } = await setup();
    const writer = writerOf(app);
    await writer.create({ name: "wt" });
    expect(await seedBundle({ client, writer, read })).toBe("seeded");
    expect((await client.teams.bundle("WT")).number).toBe(1);
    await writer.create({ name: "light" });
    await writer.write("light", { base: null, note: "", files });
    await writer.setTeam("WT", { bundle: "light" });
    expect(await seedBundle({ client, writer, read })).toBe("exists");
    expect((await client.teams.bundle("WT")).bundle).toBe("light");
  });

  it("a seed that writes version 1 of a bundle wt with no version keeps a team that has another bundle", async () => {
    const { client, app } = await setup();
    const writer = writerOf(app);
    await writer.create({ name: "light" });
    await writer.write("light", { base: null, note: "", files });
    await writer.setTeam("WT", { bundle: "light" });
    await writer.create({ name: "wt" });
    expect(await seedBundle({ client, writer, read })).toBe("seeded");
    expect(await client.bundles.versions("wt")).toHaveLength(1);
    expect((await client.teams.bundle("WT")).bundle).toBe("light");
  });

  it("sets the team on a seed after a seed that stopped after the write, and keeps a team that has another bundle", async () => {
    const { client, app, call } = await setup();
    const writer = writerOf(app);
    const broken = { ...writer, setTeam: () => Promise.reject(new Error("the seed stopped")) };
    await expect(seedBundle({ client, writer: broken, read })).rejects.toThrow("the seed stopped");
    expect((await call("GET", "/teams/WT/bundle")).status).toBe(404);
    expect(await seedBundle({ client, writer, read })).toBe("exists");
    expect(await client.teams.bundle("WT")).toMatchObject({ bundle: "wt", number: 1 });
    expect(await client.bundles.versions("wt")).toHaveLength(1);
    await writer.create({ name: "light" });
    await writer.write("light", { base: null, note: "", files });
    await writer.setTeam("WT", { bundle: "light" });
    expect(await seedBundle({ client, writer, read })).toBe("exists");
    expect((await client.teams.bundle("WT")).bundle).toBe("light");
  });

  // A client whose first list is from before another seed: the list does not show the bundle of that seed.
  const staleFirstList = (client: Client, stale: Bundle[]) => {
    let calls = 0;
    return { bundles: { ...client.bundles, list: () => (calls++ === 0 ? Promise.resolve(stale) : client.bundles.list()) } };
  };

  it("goes on when another seed created the bundle after the list (create 409)", async () => {
    const { client, app } = await setup();
    const writer = writerOf(app);
    await writer.create({ name: "wt" });
    expect(await seedBundle({ client: staleFirstList(client, []), writer, read })).toBe("seeded");
    expect(await client.teams.bundle("WT")).toMatchObject({ bundle: "wt", number: 1 });
  });

  it("writes no version when another seed wrote version 1 after the list (write 409), and sets the team", async () => {
    const { client, app } = await setup();
    const writer = writerOf(app);
    await writer.create({ name: "wt" });
    await writer.write("wt", { base: null, note: "other seed", files });
    const stale = [{ name: "wt", current: null, files: 0, skills: [], teams: [] }];
    expect(await seedBundle({ client: staleFirstList(client, stale), writer, read })).toBe("exists");
    expect(await client.bundles.versions("wt")).toHaveLength(1);
    expect(await client.teams.bundle("WT")).toMatchObject({ bundle: "wt", number: 1, note: "other seed" });
  });

  it("does not read the files when bundle wt has a version", async () => {
    const { client, app } = await setup();
    const writer = writerOf(app);
    await writer.create({ name: "wt" });
    await writer.write("wt", { base: null, note: "", files });
    const reads = () => {
      throw new Error("the seed read the files");
    };
    expect(await seedBundle({ client, writer, read: reads })).toBe("exists");
  });
});

describe("waitForApi", () => {
  it("waits until GET /health answers", async () => {
    let calls = 0;
    const health = () => (++calls < 3 ? Promise.reject(new Error("connection refused")) : Promise.resolve({ ok: true as const }));
    await waitForApi({ health }, 1000, 1);
    expect(calls).toBe(3);
  });

  it("fails after the timeout with the last error when GET /health does not answer", async () => {
    const health = () => Promise.reject(new Error("connection refused"));
    await expect(waitForApi({ health }, 20, 5)).rejects.toThrow("the api did not answer GET /health in 0.02 s: connection refused");
  });
});
