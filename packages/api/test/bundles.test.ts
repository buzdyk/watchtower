import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BUNDLE_FILE_MAX_BYTES, BUNDLE_VERSION_MAX_BYTES, createBundleWriter, createClient } from "@watchtower/contract";
import { readSeedFiles, seedBundle } from "../src/bundle-seed.ts";
import { agentRun, setup, TOKEN } from "./helpers.ts";

const files = [
  { path: "docs/skills/adr/SKILL.md", content: "# ADR\n", executable: false },
  { path: "scripts/prose-lint", content: "#!/bin/sh\n", executable: true },
];

// The options of a client on the app, as the client of setup.
const clientOptions = (app: Awaited<ReturnType<typeof setup>>["app"]) => ({
  baseUrl: "http://watchtower.test",
  token: TOKEN,
  fetch: ((input: RequestInfo | URL, init?: RequestInit) =>
    Promise.resolve(app.request(input instanceof Request ? input : String(input), init))) as typeof fetch,
});
const writerOf = (app: Awaited<ReturnType<typeof setup>>["app"]) => createBundleWriter(clientOptions(app));

// A bundle with versions 1 and 2.
async function twoVersions(call: Awaited<ReturnType<typeof setup>>["call"], name = "wt") {
  await call("POST", "/bundles", { name });
  await call("POST", `/bundles/${name}/versions`, { base: null, note: "first", files });
  return call("POST", `/bundles/${name}/versions`, { base: 1, note: "second", files: [files[0]] });
}

describe("bundles", () => {
  it("POST /bundles with a new name gives 201 and a bundle with no version", async () => {
    const { call } = await setup();
    const res = await call("POST", "/bundles", { name: "wt" });
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ name: "wt", current: null, teams: [] });
    expect((await call("GET", "/bundles")).body).toEqual([{ name: "wt", current: null, teams: [] }]);
  });

  it("POST /bundles with a name that exists gives 409", async () => {
    const { call } = await setup();
    await call("POST", "/bundles", { name: "wt" });
    const res = await call("POST", "/bundles", { name: "wt" });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe("bundle wt exists");
  });

  it("POST /bundles with a bad name gives 400", async () => {
    const { call } = await setup();
    for (const name of ["WT", "wt-", "-wt", "w t", "w--t", ""]) expect((await call("POST", "/bundles", { name })).status).toBe(400);
  });

  it("a write with base null on a bundle with no version gives 201 and version 1 with exactly the given files", async () => {
    const { call } = await setup();
    await call("POST", "/bundles", { name: "wt" });
    const res = await call("POST", "/bundles/wt/versions", { base: null, note: "first", files: [files[1], files[0]] });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ bundle: "wt", number: 1, note: "first", files });
    expect((await call("GET", "/bundles/wt/versions/1")).body).toEqual(res.body);
    const { files: _, ...summary } = res.body;
    expect((await call("GET", "/bundles")).body).toEqual([{ name: "wt", current: summary, teams: [] }]);
  });

  it("a write with base = the number of the current version gives 201 and version base + 1 with exactly the given files", async () => {
    const { call } = await setup();
    const res = await twoVersions(call);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ number: 2, note: "second", files: [files[0]] });
    // Version 1 does not change.
    expect((await call("GET", "/bundles/wt/versions/1")).body.files).toEqual(files);
    expect((await call("GET", "/bundles/wt/versions/2")).body.files).toEqual([files[0]]);
  });

  it("a write with another base gives 409 that names the current number", async () => {
    const { call } = await setup();
    await twoVersions(call);
    for (const base of [null, 1, 3]) {
      const res = await call("POST", "/bundles/wt/versions", { base, note: "", files });
      expect(res.status).toBe(409);
      expect(res.body.error).toBe("the current version of bundle wt is 2");
    }
    await call("POST", "/bundles", { name: "empty" });
    const res = await call("POST", "/bundles/empty/versions", { base: 1, note: "", files });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe("bundle empty has no version");
    expect((await call("GET", "/bundles/wt/versions")).body.map((v: { number: number }) => v.number)).toEqual([2, 1]);
  });

  it("a write with two files of one path, a bad path, or no files gives 400", async () => {
    const { call } = await setup();
    await call("POST", "/bundles", { name: "wt" });
    const write = (files: unknown[]) => call("POST", "/bundles/wt/versions", { base: null, note: "", files });
    const file = (path: string) => ({ path, content: "x", executable: false });
    expect((await write([file("a.md"), file("a.md")])).status).toBe(400);
    expect((await write([file("a"), file("a/b.md")])).status).toBe(400);
    for (const path of ["/a.md", "../a.md", "a/../b.md", "a/./b.md", "a//b.md", "a/", "", "a\\b.md", "."]) {
      expect((await write([file(path)])).status, path).toBe(400);
    }
    expect((await write([])).status).toBe(400);
    expect((await call("GET", "/bundles/wt/versions")).body).toEqual([]);
  });

  it("a write with files equal to the current version gives 409 and makes no new version", async () => {
    const { call } = await setup();
    await call("POST", "/bundles", { name: "wt" });
    await call("POST", "/bundles/wt/versions", { base: null, note: "first", files });
    // The order of the files and the note do not count.
    const res = await call("POST", "/bundles/wt/versions", { base: 1, note: "again", files: [files[1], files[0]] });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe("the files are equal to the files of version 1 of bundle wt");
    expect((await call("GET", "/bundles/wt/versions")).body).toHaveLength(1);
    // A change of the executable flag is a change.
    expect((await call("POST", "/bundles/wt/versions", { base: 1, note: "", files: [files[0], { ...files[1]!, executable: false }] })).status).toBe(201);
  });

  it("a write above the size limit of a file or of a version gives 413", async () => {
    const { call } = await setup();
    await call("POST", "/bundles", { name: "wt" });
    const big = "x".repeat(BUNDLE_FILE_MAX_BYTES + 1);
    let res = await call("POST", "/bundles/wt/versions", { base: null, note: "", files: [{ path: "a.md", content: big, executable: false }] });
    expect(res.status).toBe(413);
    // Multi-byte characters count in UTF-8 bytes.
    const wide = "é".repeat(BUNDLE_FILE_MAX_BYTES / 2 + 1);
    res = await call("POST", "/bundles/wt/versions", { base: null, note: "", files: [{ path: "a.md", content: wide, executable: false }] });
    expect(res.status).toBe(413);
    const count = BUNDLE_VERSION_MAX_BYTES / BUNDLE_FILE_MAX_BYTES + 1;
    const full = "x".repeat(BUNDLE_FILE_MAX_BYTES);
    const many = Array.from({ length: count }, (_, i) => ({ path: `f${i}.md`, content: full, executable: false }));
    res = await call("POST", "/bundles/wt/versions", { base: null, note: "", files: many });
    expect(res.status).toBe(413);
    expect((await call("GET", "/bundles/wt/versions")).body).toEqual([]);
    // At the limit, the write goes in.
    res = await call("POST", "/bundles/wt/versions", { base: null, note: "", files: many.slice(1) });
    expect(res.status).toBe(201);
  });

  it("a read of a version or a bundle that does not exist gives 404", async () => {
    const { call } = await setup();
    expect((await call("GET", "/bundles/nope/versions")).status).toBe(404);
    expect((await call("GET", "/bundles/nope/versions/1")).status).toBe(404);
    expect((await call("POST", "/bundles/nope/versions", { base: null, note: "", files })).status).toBe(404);
    await call("POST", "/bundles", { name: "wt" });
    expect((await call("GET", "/bundles/wt/versions")).body).toEqual([]);
    for (const number of ["1", "0", "-1", "x", "1.5", "99999999999"]) {
      expect((await call("GET", `/bundles/wt/versions/${number}`)).status, number).toBe(404);
    }
  });

  it("GET /bundles/:name/versions lists the summaries, newest first", async () => {
    const { call } = await setup();
    await twoVersions(call);
    const res = await call("GET", "/bundles/wt/versions");
    expect(res.body).toHaveLength(2);
    expect(res.body[0]).toEqual({ id: expect.any(String), bundle: "wt", number: 2, note: "second", createdAt: expect.any(String) });
    expect(res.body[1]).toMatchObject({ number: 1, note: "first" });
  });
});

describe("the bundle of a team", () => {
  it("GET /teams/:team/bundle gives 404 for a team with no bundle, or a bundle with no version", async () => {
    const { call } = await setup();
    expect((await call("GET", "/teams/WT/bundle")).status).toBe(404);
    await call("POST", "/bundles", { name: "wt" });
    expect((await call("PUT", "/teams/WT/bundle", { bundle: "wt" })).body).toEqual({ name: "wt", current: null, teams: ["WT"] });
    expect((await call("GET", "/teams/WT/bundle")).status).toBe(404);
  });

  it("GET /teams/:team/bundle gives the current version of the bundle of the team", async () => {
    const { call } = await setup();
    await twoVersions(call);
    await call("PUT", "/teams/WT/bundle", { bundle: "wt" });
    const res = await call("GET", "/teams/WT/bundle");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ bundle: "wt", number: 2, files: [files[0]] });
  });

  it("PUT /teams/:team/bundle with an unknown bundle gives 404", async () => {
    const { call } = await setup();
    expect((await call("PUT", "/teams/WT/bundle", { bundle: "nope" })).status).toBe(404);
  });

  it("an unknown team gives 400", async () => {
    const { call } = await setup();
    expect((await call("GET", "/teams/XX/bundle")).status).toBe(400);
    expect((await call("PUT", "/teams/XX/bundle", { bundle: "wt" })).status).toBe(400);
  });

  it("PUT /teams/:team/bundle again moves the team to the new bundle, and the next read gets its current version", async () => {
    const { call } = await setup();
    await twoVersions(call, "wt");
    await call("POST", "/bundles", { name: "light" });
    await call("POST", "/bundles/light/versions", { base: null, note: "light", files: [files[1]] });
    await call("PUT", "/teams/WT/bundle", { bundle: "wt" });
    await call("PUT", "/teams/NS/bundle", { bundle: "wt" });
    expect((await call("GET", "/bundles")).body.map((b: { name: string; teams: string[] }) => [b.name, b.teams])).toEqual([
      ["light", []],
      ["wt", ["NS", "WT"]],
    ]);
    const res = await call("PUT", "/teams/WT/bundle", { bundle: "light" });
    expect(res.body).toMatchObject({ name: "light", current: { number: 1 }, teams: ["WT"] });
    expect((await call("GET", "/teams/WT/bundle")).body).toMatchObject({ bundle: "light", number: 1, files: [files[1]] });
    expect((await call("GET", "/teams/NS/bundle")).body).toMatchObject({ bundle: "wt", number: 2 });
  });
});

describe("the bundle version of a run", () => {
  it("a change to running with bundleVersionId: the run holds it, and a later turn replaces it", async () => {
    const { call, client } = await setup();
    await twoVersions(call);
    const [v2, v1] = (await call("GET", "/bundles/wt/versions")).body as { id: string }[];
    const run = await agentRun(client, "WT-1");
    expect(run.bundleVersionId).toBeNull();
    await client.runs.update(run.id, { status: "waiting" });
    expect((await client.runs.update(run.id, { status: "running", bundleVersionId: v1!.id })).bundleVersionId).toBe(v1!.id);
    // A change of another field keeps it.
    await client.runs.update(run.id, { status: "waiting" });
    expect((await client.runs.get(run.id)).bundleVersionId).toBe(v1!.id);
    expect((await client.runs.update(run.id, { status: "running", bundleVersionId: v2!.id })).bundleVersionId).toBe(v2!.id);
    await client.runs.update(run.id, { status: "waiting" });
    // A turn that loaded no bundle.
    expect((await client.runs.update(run.id, { status: "running" })).bundleVersionId).toBeNull();
  });

  it("each run read joins bundleVersion: the bundle and the number of the version, or null for a run with none", async () => {
    const { call, client } = await setup();
    await twoVersions(call);
    const [, v1] = (await call("GET", "/bundles/wt/versions")).body as { id: string }[];
    const loaded = await agentRun(client, "WT-1");
    const none = await agentRun(client, "WT-2");
    expect(loaded.bundleVersion).toBeNull();
    await client.runs.update(loaded.id, { status: "waiting" });
    const version = { bundle: "wt", number: 1 };
    expect((await client.runs.update(loaded.id, { status: "running", bundleVersionId: v1!.id })).bundleVersion).toEqual(version);
    expect((await client.runs.get(loaded.id)).bundleVersion).toEqual(version);
    expect((await client.runs.get(none.id)).bundleVersion).toBeNull();
    const list = await client.runs.list();
    expect(list.find((r) => r.id === loaded.id)!.bundleVersion).toEqual(version);
    expect(list.find((r) => r.id === none.id)!.bundleVersion).toBeNull();
    expect((await client.watches.get(loaded.watchId)).runs.map((r) => r.bundleVersion)).toEqual([version]);
    expect((await client.watches.get(none.watchId)).runs.map((r) => r.bundleVersion)).toEqual([null]);
    const inProgress = await client.inProgress.list();
    expect(inProgress.find((w) => w.id === loaded.watchId)!.latestRun!.bundleVersion).toEqual(version);
    expect(inProgress.find((w) => w.id === none.watchId)!.latestRun!.bundleVersion).toBeNull();
    // A turn that loaded no bundle.
    await client.runs.update(loaded.id, { status: "waiting" });
    expect((await client.runs.update(loaded.id, { status: "running" })).bundleVersion).toBeNull();
  });

  it("the ops reads join bundleVersion too: the last run of GET /ops, and the active run of the 409 of POST /ops", async () => {
    const { call, client } = await setup();
    await twoVersions(call);
    const [, v1] = (await call("GET", "/bundles/wt/versions")).body as { id: string }[];
    const { run } = await client.ops.start({ action: "runner" });
    await client.runs.claim({ kind: "ops" });
    await client.runs.update(run.id, { status: "waiting" });
    await client.runs.update(run.id, { status: "running", bundleVersionId: v1!.id });
    const version = { bundle: "wt", number: 1 };
    const ops = await call("GET", "/ops");
    expect(ops.body).toMatchObject({ last: { runner: { id: run.id, bundleVersion: version }, pull: null } });
    const busy = await call("POST", "/ops", { action: "up" });
    expect(busy.status).toBe(409);
    expect(busy.body).toMatchObject({ id: run.id, bundleVersion: version });
  });

  it("bundleVersionId of a version that does not exist gives 400, and the run does not change", async () => {
    const { call, client } = await setup();
    const run = await agentRun(client, "WT-1");
    await client.runs.update(run.id, { status: "waiting" });
    const res = await call("PATCH", `/runs/${run.id}`, { status: "running", bundleVersionId: "nope" });
    expect(res.status).toBe(400);
    expect((await client.runs.get(run.id)).status).toBe("waiting");
  });

  it("bundleVersionId without the change to running gives 400", async () => {
    const { call, client } = await setup();
    await twoVersions(call);
    const [v2] = (await call("GET", "/bundles/wt/versions")).body as { id: string }[];
    const run = await agentRun(client, "WT-1");
    expect((await call("PATCH", `/runs/${run.id}`, { status: "waiting", bundleVersionId: v2!.id })).status).toBe(400);
    expect((await call("PATCH", `/runs/${run.id}`, { bundleVersionId: v2!.id })).status).toBe(400);
  });
});

describe("the bundle clients", () => {
  it("the client has only the reads, and the bundle writer has the writes", async () => {
    const { app } = await setup();
    const client = createClient(clientOptions(app));
    const writer = writerOf(app);
    expect(await writer.create({ name: "wt" })).toEqual({ name: "wt", current: null, teams: [] });
    const v1 = await writer.write("wt", { base: null, note: "first", files });
    expect(await writer.setTeam("WT", { bundle: "wt" })).toMatchObject({ teams: ["WT"] });
    const { files: _, ...summary } = v1;
    expect(await client.bundles.list()).toEqual([{ name: "wt", current: summary, teams: ["WT"] }]);
    expect(await client.bundles.versions("wt")).toHaveLength(1);
    expect(await client.bundles.version("wt", 1)).toEqual(v1);
    expect(await client.teams.bundle("WT")).toEqual(v1);
  });
});

describe("bundle:seed", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  // A git repo with a commit on main, and origin/main at it.
  function repo(): string {
    const dir = mkdtempSync(join(tmpdir(), "bundle-seed-"));
    dirs.push(dir);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
    git("init", "-q", "-b", "main");
    const write = (path: string, content: string, mode = 0o644) => {
      mkdirSync(join(dir, path, ".."), { recursive: true });
      writeFileSync(join(dir, path), content);
      chmodSync(join(dir, path), mode);
    };
    write("docs/skills/adr/SKILL.md", "# ADR\n");
    write("docs/agents/prose.md", "Prose é\n");
    write("docs/adrs/0001.md", "not in the bundle\n");
    write("scripts/prose-lint", "#!/bin/sh\n", 0o755);
    write("scripts/open-threads", "#!/bin/sh\necho threads\n", 0o755);
    write("scripts/worktree", "#!/bin/sh\n", 0o755);
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    // A change after origin/main is not in the seed.
    write("docs/skills/adr/SKILL.md", "# Changed\n");
    return dir;
  }

  it("reads the instruction files of origin/main with the git file mode", () => {
    expect(readSeedFiles(repo())).toEqual([
      { path: "docs/agents/prose.md", content: "Prose é\n", executable: false },
      { path: "docs/skills/adr/SKILL.md", content: "# ADR\n", executable: false },
      { path: "scripts/open-threads", content: "#!/bin/sh\necho threads\n", executable: true },
      { path: "scripts/prose-lint", content: "#!/bin/sh\n", executable: true },
    ]);
  });

  it("reads the paths from the top of the checkout when cwd is a directory in it", () => {
    const dir = repo();
    expect(readSeedFiles(join(dir, "scripts"))).toEqual(readSeedFiles(dir));
  });

  it("fails when origin/main has none of the files", () => {
    expect(() => readSeedFiles(repo(), "origin/main", ["nope"])).toThrow("origin/main has no file in nope");
  });

  it("refuses a file that is not a regular file", () => {
    const dir = repo();
    symlinkSync("SKILL.md", join(dir, "docs/skills/adr/LINK.md"));
    execFileSync("git", ["add", "-A"], { cwd: dir });
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "link"], { cwd: dir });
    execFileSync("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd: dir });
    expect(() => readSeedFiles(dir)).toThrow(/LINK\.md .* has the mode 120000/);
  });

  it("writes bundle wt version 1 and sets it as the bundle of WT; a second seed does nothing", async () => {
    const { client, app } = await setup();
    const writer = writerOf(app);
    const dir = repo();
    const seed = () => seedBundle({ client, writer, files: () => readSeedFiles(dir), note: "seed" });
    expect(await seed()).toBe("seeded");
    const version = await client.teams.bundle("WT");
    expect(version).toMatchObject({ bundle: "wt", number: 1, note: "seed" });
    expect(version.files).toEqual(readSeedFiles(dir));
    expect(version.files.filter((f) => f.executable).map((f) => f.path)).toEqual(["scripts/open-threads", "scripts/prose-lint"]);
    expect(await seed()).toBe("exists");
    expect(await client.bundles.versions("wt")).toHaveLength(1);
  });

  it("finishes a bundle wt with no version, and leaves a bundle wt with a version as it is", async () => {
    const { client, app } = await setup();
    const writer = writerOf(app);
    await writer.create({ name: "wt" });
    const dir = repo();
    expect(await seedBundle({ client, writer, files: () => readSeedFiles(dir), note: "seed" })).toBe("seeded");
    expect((await client.teams.bundle("WT")).number).toBe(1);
    await writer.create({ name: "light" });
    await writer.write("light", { base: null, note: "", files });
    await writer.setTeam("WT", { bundle: "light" });
    expect(await seedBundle({ client, writer, files: () => readSeedFiles(dir), note: "seed" })).toBe("exists");
    expect((await client.teams.bundle("WT")).bundle).toBe("light");
  });
});
