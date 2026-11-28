import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type Bundle,
  BUNDLE_FILE_MAX_BYTES,
  BUNDLE_FILES_MAX,
  BUNDLE_PATH_MAX,
  BUNDLE_VERSION_MAX_BYTES,
  type Client,
  createBundleWriter,
  createClient,
  RUN_IS_NOT_RUNNING,
  RUN_TURN_OF_OTHER_RUNNER,
} from "@watchtower/contract";
import {
  addHandoffFiles,
  readHandoffFiles,
  readSeedFile,
  readSeedFiles,
  readSeedSource,
  SEED_COMMIT,
  SEED_EXCLUDED,
  SEED_FILE,
  SEED_PATHS,
  seedBundle,
  waitForApi,
} from "../src/bundle-seed.ts";
import { WRITE_BODY_MAX_BYTES } from "../src/routes/bundles.ts";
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
    expect(res.body).toEqual({ name: "wt", current: null, files: 0, skills: [], teams: [] });
    expect((await call("GET", "/bundles")).body).toEqual([{ name: "wt", current: null, files: 0, skills: [], teams: [] }]);
  });

  it("GET /bundles lists the bundles in the order of their create, with no seq", async () => {
    const { call } = await setup();
    for (const name of ["wt", "light", "a"]) await call("POST", "/bundles", { name });
    await call("POST", "/bundles/light/versions", { base: null, note: "", files });
    const res = await call("GET", "/bundles");
    expect(res.body.map((b: { name: string }) => b.name)).toEqual(["wt", "light", "a"]);
    expect(Object.keys(res.body[1])).not.toContain("seq");
    expect(Object.keys(res.body[1].current)).not.toContain("seq");
  });

  it("GET /bundles gives the count of the files of the current version of each bundle", async () => {
    const { call } = await setup();
    await twoVersions(call);
    await call("POST", "/bundles", { name: "light" });
    const res = await call("GET", "/bundles");
    expect(res.body.map((b: { name: string; files: number }) => [b.name, b.files])).toEqual([
      ["wt", 1],
      ["light", 0],
    ]);
  });

  it("GET /bundles gives the names of the skills of the current version, in name order: each docs/skills/<name>/SKILL.md", async () => {
    const { call } = await setup();
    const skill = (path: string) => ({ path, content: "# Skill\n", executable: false });
    await call("POST", "/bundles", { name: "wt" });
    await call("POST", "/bundles/wt/versions", { base: null, note: "", files: [skill("docs/skills/old/SKILL.md")] });
    await call("POST", "/bundles/wt/versions", {
      base: 1,
      note: "",
      files: [
        skill("docs/skills/zed/SKILL.md"),
        skill("docs/skills/adr/SKILL.md"),
        skill("docs/skills/adr/notes.md"),
        // In path order grill-pr-review comes first: "-" comes before "/".
        skill("docs/skills/grill-pr-review/SKILL.md"),
        skill("docs/skills/grill-pr/SKILL.md"),
        skill("docs/skills/a/b/SKILL.md"),
        skill("docs/skills/SKILL.md"),
        skill("other/skills/x/SKILL.md"),
        skill("docs/agents/prose.md"),
      ],
    });
    await call("POST", "/bundles", { name: "light" });
    const res = await call("GET", "/bundles");
    expect(res.body.map((b: Bundle) => [b.name, b.skills])).toEqual([
      ["wt", ["adr", "grill-pr", "grill-pr-review", "zed"]],
      ["light", []],
    ]);
  });

  it("GET /bundles counts the files of the newest version only, and the count reads only the ids of the newest versions", async () => {
    const sent: { query: string; params: unknown[] }[] = [];
    const { call } = await setup({ logger: { logQuery: (query, params) => sent.push({ query, params }) } });
    const more = [...files, { path: "docs/agents/prose.md", content: "# Prose\n", executable: false }];
    await call("POST", "/bundles", { name: "wt" });
    await call("POST", "/bundles/wt/versions", { base: null, note: "", files: [files[0]] });
    await call("POST", "/bundles/wt/versions", { base: 1, note: "", files: more });
    await call("POST", "/bundles/wt/versions", { base: 2, note: "", files });
    await twoVersions(call, "light");
    sent.length = 0;
    const res = await call("GET", "/bundles");
    expect(res.body.map((b: Bundle) => [b.name, b.current?.number, b.files])).toEqual([
      ["wt", 3, 2],
      ["light", 2, 1],
    ]);
    const counted = sent.filter((q) => /count\(/i.test(q.query) && q.query.includes('"bundle_files"'));
    expect(counted).toHaveLength(1);
    expect(counted[0]!.params.toSorted()).toEqual(res.body.map((b: Bundle) => b.current!.id).toSorted());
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
    expect((await call("GET", "/bundles")).body).toEqual([{ name: "wt", current: summary, files: 2, skills: ["adr"], teams: [] }]);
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

  it("a write with a note above the limit of a version, or a note and files above it together, gives 413", async () => {
    const { call } = await setup();
    await call("POST", "/bundles", { name: "wt" });
    let res = await call("POST", "/bundles/wt/versions", { base: null, note: "x".repeat(BUNDLE_VERSION_MAX_BYTES + 1), files });
    expect(res.status).toBe(413);
    const full = "x".repeat(BUNDLE_FILE_MAX_BYTES);
    const count = BUNDLE_VERSION_MAX_BYTES / BUNDLE_FILE_MAX_BYTES;
    const many = Array.from({ length: count }, (_, i) => ({ path: `f${i}.md`, content: full, executable: false }));
    res = await call("POST", "/bundles/wt/versions", { base: null, note: "x", files: many });
    expect(res.status).toBe(413);
    expect(res.body.error).toBe(`the contents and the note have ${BUNDLE_VERSION_MAX_BYTES + 1} bytes; the limit of a version is ${BUNDLE_VERSION_MAX_BYTES}`);
    expect((await call("GET", "/bundles/wt/versions")).body).toEqual([]);
  });

  it("a version at its limit goes in through the body limit, also when each byte takes the longest JSON escape", async () => {
    const { call } = await setup();
    await call("POST", "/bundles", { name: "wt" });
    // U+0001 takes 6 bytes in JSON: \u0001.
    const full = "\u0001".repeat(BUNDLE_FILE_MAX_BYTES);
    const count = BUNDLE_VERSION_MAX_BYTES / BUNDLE_FILE_MAX_BYTES;
    const path = (i: number) => `${i}`.padEnd(BUNDLE_PATH_MAX, "\u0001");
    const many = Array.from({ length: count }, (_, i) => ({ path: path(i), content: full, executable: false }));
    const body = JSON.stringify({ base: null, note: "", files: many });
    expect(body.length).toBeGreaterThan(6 * BUNDLE_VERSION_MAX_BYTES);
    const res = await call("POST", "/bundles/wt/versions", body);
    expect(res.status).toBe(201);
    expect(res.body.files).toHaveLength(count);
  });

  it("a body above the body limit gives 413 from the body limit", async () => {
    const { call } = await setup();
    await call("POST", "/bundles", { name: "wt" });
    const body = JSON.stringify({ base: null, note: "x".repeat(WRITE_BODY_MAX_BYTES), files });
    const res = await call("POST", "/bundles/wt/versions", body);
    expect(res.status).toBe(413);
    expect(res.body.error).toBe(`the body is above ${WRITE_BODY_MAX_BYTES} bytes`);
    expect((await call("GET", "/bundles/wt/versions")).body).toEqual([]);
  });

  it("a write with more than BUNDLE_FILES_MAX files, or a path above BUNDLE_PATH_MAX, gives 400", async () => {
    const { call } = await setup();
    await call("POST", "/bundles", { name: "wt" });
    const write = (files: unknown[]) => call("POST", "/bundles/wt/versions", { base: null, note: "", files });
    const file = (path: string) => ({ path, content: "", executable: false });
    expect((await write(Array.from({ length: BUNDLE_FILES_MAX + 1 }, (_, i) => file(`f${i}`)))).status).toBe(400);
    expect((await write([file("a".repeat(BUNDLE_PATH_MAX + 1))])).status).toBe(400);
    expect((await call("GET", "/bundles/wt/versions")).body).toEqual([]);
    // At the limits, the write goes in.
    expect((await write(Array.from({ length: BUNDLE_FILES_MAX }, (_, i) => file(`f${i}`)))).status).toBe(201);
    expect((await call("POST", "/bundles/wt/versions", { base: 1, note: "", files: [file("a".repeat(BUNDLE_PATH_MAX))] })).status).toBe(201);
  });

  it("a write with U+0000 or a lone surrogate in a content, a path or the note gives 400, and the store keeps no changed text", async () => {
    const { call } = await setup();
    await call("POST", "/bundles", { name: "wt" });
    // The JSON escapes stay in the body: JSON.stringify gives \u0000 and a lone \ud800 as escapes.
    const write = (note: string, path: string, content: string) =>
      call("POST", "/bundles/wt/versions", JSON.stringify({ base: null, note, files: [{ path, content, executable: false }] }));
    for (const bad of ["a\u0000b", "a\ud800b", "a\udc00", "\ud800"]) {
      expect((await write("", "a.md", bad)).status, `content ${JSON.stringify(bad)}`).toBe(400);
      expect((await write("", `a${bad}.md`, "x")).status, `path ${JSON.stringify(bad)}`).toBe(400);
      expect((await write(bad, "a.md", "x")).status, `note ${JSON.stringify(bad)}`).toBe(400);
    }
    expect((await call("GET", "/bundles/wt/versions")).body).toEqual([]);
    // A pair of surrogates is one character: the write goes in, and the read gives it as it is.
    const res = await write("\ud83d\ude00", "a.md", "\ud83d\ude00 \u0001");
    expect(res.status).toBe(201);
    expect((await call("GET", "/bundles/wt/versions/1")).body.files[0].content).toBe("\ud83d\ude00 \u0001");
  });

  it("a write with a body that is not valid UTF-8 gives 400", async () => {
    const { app } = await setup();
    await app.request("/bundles", {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "wt" }),
    });
    const head = new TextEncoder().encode('{"base":null,"note":"","files":[{"path":"a.md","executable":false,"content":"');
    const tail = new TextEncoder().encode('"}]}');
    const body = new Uint8Array([...head, 0xff, 0xfe, ...tail]);
    const res = await app.request("/bundles/wt/versions", {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body,
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "the body is not valid UTF-8" });
  });

  it("two writes on the same base at the same time give one 201 and one 409, not 500", async () => {
    const { call } = await setup();
    await call("POST", "/bundles", { name: "wt" });
    const write = (note: string) => call("POST", "/bundles/wt/versions", { base: null, note, files });
    const results = await Promise.all([write("one"), write("two")]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect((await call("GET", "/bundles/wt/versions")).body).toHaveLength(1);
  });

  it("a read of a version or a bundle that does not exist gives 404", async () => {
    const { call } = await setup();
    expect((await call("GET", "/bundles/nope/versions")).status).toBe(404);
    expect((await call("GET", "/bundles/nope/versions/1")).status).toBe(404);
    expect((await call("POST", "/bundles/nope/versions", { base: null, note: "", files })).status).toBe(404);
    await call("POST", "/bundles", { name: "wt" });
    expect((await call("GET", "/bundles/wt/versions")).body).toEqual([]);
    for (const number of ["1", "0", "-1", "x", "1.5", "99999999999", "2147483648"]) {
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
    expect((await call("PUT", "/teams/WT/bundle", { bundle: "wt" })).body).toEqual({ name: "wt", current: null, files: 0, skills: [], teams: ["WT"] });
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

  it("a team key that is not valid gives 400, and a team with no bundle gives 404", async () => {
    const { call } = await setup();
    expect((await call("GET", "/teams/wt/bundle")).status).toBe(400);
    expect((await call("PUT", "/teams/wt/bundle", { bundle: "wt" })).status).toBe(400);
    expect((await call("GET", "/teams/AB2/bundle")).status).toBe(404);
  });

  it("PUT /teams/:team/bundle again moves the team to the new bundle, and the next read gets its current version", async () => {
    const { call } = await setup();
    await twoVersions(call, "wt");
    await call("POST", "/bundles", { name: "light" });
    await call("POST", "/bundles/light/versions", { base: null, note: "light", files: [files[1]] });
    await call("PUT", "/teams/WT/bundle", { bundle: "wt" });
    await call("PUT", "/teams/NS/bundle", { bundle: "wt" });
    expect((await call("GET", "/bundles")).body.map((b: { name: string; teams: string[] }) => [b.name, b.teams])).toEqual([
      ["wt", ["NS", "WT"]],
      ["light", []],
    ]);
    const res = await call("PUT", "/teams/WT/bundle", { bundle: "light" });
    expect(res.body).toMatchObject({ name: "light", current: { number: 1 }, teams: ["WT"] });
    expect((await call("GET", "/teams/WT/bundle")).body).toMatchObject({ bundle: "light", number: 1, files: [files[1]] });
    expect((await call("GET", "/teams/NS/bundle")).body).toMatchObject({ bundle: "wt", number: 2 });
  });
});

describe("the bundle version of a run", () => {
  const RUNNER = "00000000-0000-4000-8000-000000000001";
  const OTHER = "00000000-0000-4000-8000-000000000002";

  // The ids of versions 2 and 1 of bundle wt.
  async function versionIds(call: Awaited<ReturnType<typeof setup>>["call"]) {
    await twoVersions(call);
    const [v2, v1] = (await call("GET", "/bundles/wt/versions")).body as { id: string }[];
    return { v1: v1!.id, v2: v2!.id };
  }

  // A run that the runner claimed: the first turn starts with the claim, with no change to running.
  async function claimedRun(client: Awaited<ReturnType<typeof setup>>["client"]) {
    const { run } = await client.watches.create({ issue: "WT-1" }, { team: "WT" });
    const claimed = await client.runs.claim({ runner: RUNNER, team: "WT" });
    expect(claimed?.id).toBe(run.id);
    return claimed!;
  }

  it("a change to running with bundleVersionId: the run holds it, and a later turn replaces it", async () => {
    const { call, client } = await setup();
    const { v1, v2 } = await versionIds(call);
    const run = await agentRun(client, "WT-1");
    expect(run.bundleVersionId).toBeNull();
    expect(run.bundleVersion).toBeNull();
    await client.runs.update(run.id, { status: "waiting" });
    const running = await client.runs.update(run.id, { status: "running", bundleVersionId: v1 });
    expect(running.bundleVersionId).toBe(v1);
    expect(running.bundleVersion).toEqual({ bundle: "wt", number: 1 });
    // The change to waiting keeps it.
    await client.runs.update(run.id, { status: "waiting" });
    expect((await client.runs.get(run.id)).bundleVersionId).toBe(v1);
    expect((await client.runs.update(run.id, { status: "running", bundleVersionId: v2 })).bundleVersionId).toBe(v2);
    await client.runs.update(run.id, { status: "waiting" });
    // A turn that loaded no bundle.
    const none = await client.runs.update(run.id, { status: "running" });
    expect(none.bundleVersionId).toBeNull();
    expect(none.bundleVersion).toBeNull();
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
    expect((await client.watches.get(loaded.watchId!)).runs.map((r) => r.bundleVersion)).toEqual([version]);
    expect((await client.watches.get(none.watchId!)).runs.map((r) => r.bundleVersion)).toEqual([null]);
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
    const { run } = await client.ops.start({ action: "runner", team: "WT" });
    await client.runs.claim({ kind: "ops", team: "WT" });
    await client.runs.update(run.id, { status: "waiting" });
    await client.runs.update(run.id, { status: "running", bundleVersionId: v1!.id });
    const version = { bundle: "wt", number: 1 };
    const ops = await call("GET", "/ops?team=WT");
    expect(ops.body).toMatchObject({ last: { runner: { id: run.id, bundleVersion: version }, pull: null } });
    const busy = await call("POST", "/ops", { action: "up", team: "WT" });
    expect(busy.status).toBe(409);
    expect(busy.body).toMatchObject({ id: run.id, bundleVersion: version });
  });

  it("bundleVersionId of a version that does not exist gives 400, and the run does not change", async () => {
    const { call, client } = await setup();
    const run = await agentRun(client, "WT-1");
    await client.runs.update(run.id, { status: "waiting" });
    const res = await call("PATCH", `/runs/${run.id}`, { status: "running", bundleVersionId: "nope" });
    expect(res.status).toBe(400);
    const after = await client.runs.get(run.id);
    expect(after.status).toBe("waiting");
    expect(after.bundleVersionId).toBeNull();
  });

  it("bundleVersionId with a status other than running, or with no status and no runner, gives 400", async () => {
    const { call, client } = await setup();
    const { v2 } = await versionIds(call);
    const run = await agentRun(client, "WT-1");
    expect((await call("PATCH", `/runs/${run.id}`, { status: "waiting", bundleVersionId: v2 })).status).toBe(400);
    expect((await call("PATCH", `/runs/${run.id}`, { bundleVersionId: v2 })).status).toBe(400);
    expect((await client.runs.get(run.id)).bundleVersionId).toBeNull();
  });

  it("the claim sets bundleVersionId null, and the runner of the turn then sets it with a write of it alone", async () => {
    const { call, client } = await setup();
    const { v1, v2 } = await versionIds(call);
    const claimed = await claimedRun(client);
    expect(claimed.bundleVersionId).toBeNull();
    const held = await client.runs.update(claimed.id, { bundleVersionId: v1, runner: RUNNER });
    expect(held).toMatchObject({ status: "running", bundleVersionId: v1, bundleVersion: { bundle: "wt", number: 1 } });
    expect((await client.runs.get(claimed.id)).bundleVersion).toEqual({ bundle: "wt", number: 1 });
    expect((await client.runs.list({ issue: "WT-1" }))[0]).toMatchObject({ bundleVersionId: v1, bundleVersion: { bundle: "wt", number: 1 } });
    // The turn loads another version: the write again replaces it.
    expect((await client.runs.update(claimed.id, { bundleVersionId: v2, runner: RUNNER })).bundleVersion).toEqual({ bundle: "wt", number: 2 });
    // Back to the queue and a new claim: the version of the earlier turn does not stay.
    await client.runs.update(claimed.id, { status: "queued" });
    expect((await client.runs.get(claimed.id)).bundleVersionId).toBe(v2);
    const again = await client.runs.claim({ runner: RUNNER, team: "WT" });
    expect(again).toMatchObject({ id: claimed.id, bundleVersionId: null, bundleVersion: null });
  });

  it("a write of bundleVersionId alone from another runner, or on a run that is not running, gives 409 and the run does not change", async () => {
    const { call, client } = await setup();
    const { v1 } = await versionIds(call);
    const claimed = await claimedRun(client);
    let res = await call("PATCH", `/runs/${claimed.id}`, { bundleVersionId: v1, runner: OTHER });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe(RUN_TURN_OF_OTHER_RUNNER);
    expect((await client.runs.get(claimed.id)).bundleVersionId).toBeNull();
    await client.runs.update(claimed.id, { status: "waiting", runner: RUNNER });
    res = await call("PATCH", `/runs/${claimed.id}`, { bundleVersionId: v1, runner: RUNNER });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe(RUN_IS_NOT_RUNNING);
    expect((await client.runs.get(claimed.id)).bundleVersionId).toBeNull();
  });

  it("a write of bundleVersionId alone with a version that does not exist gives 400, and the run does not change", async () => {
    const { call, client } = await setup();
    const { v1 } = await versionIds(call);
    const claimed = await claimedRun(client);
    await client.runs.update(claimed.id, { bundleVersionId: v1, runner: RUNNER });
    const res = await call("PATCH", `/runs/${claimed.id}`, { bundleVersionId: "nope", runner: RUNNER });
    expect(res.status).toBe(400);
    expect((await client.runs.get(claimed.id)).bundleVersionId).toBe(v1);
  });

  it("setBundle of the client records the bundle version of the running turn, and the run stays running", async () => {
    const { call, client } = await setup();
    const { v1, v2 } = await versionIds(call);
    const claimed = await claimedRun(client);
    expect(await client.runs.setBundle(claimed.id, { bundleVersionId: v1, runner: RUNNER })).toMatchObject({ status: "running", bundleVersionId: v1 });
    expect((await client.runs.setBundle(claimed.id, { bundleVersionId: v2, runner: RUNNER })).bundleVersionId).toBe(v2);
  });
});

describe("the bundle clients", () => {
  it("the client has only the reads, and the bundle writer has the writes", async () => {
    const { app } = await setup();
    const client = createClient(clientOptions(app));
    const writer = writerOf(app);
    expect(await writer.create({ name: "wt" })).toEqual({ name: "wt", current: null, files: 0, skills: [], teams: [] });
    const v1 = await writer.write("wt", { base: null, note: "first", files });
    expect(await writer.setTeam("WT", { bundle: "wt" })).toMatchObject({ teams: ["WT"] });
    const { files: _, ...summary } = v1;
    expect(await client.bundles.list()).toEqual([{ name: "wt", current: summary, files: 2, skills: ["adr"], teams: ["WT"] }]);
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
  const tempDir = () => {
    const dir = mkdtempSync(join(tmpdir(), "bundle-seed-"));
    dirs.push(dir);
    return dir;
  };

  // A git repo with a commit on main, and origin/main at it when origin is true.
  function repo({ origin = true } = {}): string {
    const dir = tempDir();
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
    write("scripts/prose-lint.d/patterns", "rule x ## hint\n");
    write("scripts/open-threads", "#!/bin/sh\necho threads\n", 0o755);
    write("scripts/worktree", "#!/bin/sh\n", 0o755);
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
    if (origin) git("update-ref", "refs/remotes/origin/main", "HEAD");
    // A change after origin/main is not in the seed.
    write("docs/skills/adr/SKILL.md", "# Changed\n");
    return dir;
  }

  // The top of the checkout of this test: the real instruction files.
  const checkout = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: import.meta.dirname }).toString().trim();

  it("reads the instruction files of origin/main with the git file mode", () => {
    const dir = repo();
    const source = readSeedFiles(dir, "origin/main");
    expect(source.from).toBe(`origin/main ${execFileSync("git", ["rev-parse", "origin/main"], { cwd: dir }).toString().trim()}`);
    expect(source.files).toEqual([
      { path: "docs/agents/prose.md", content: "Prose é\n", executable: false },
      { path: "docs/skills/adr/SKILL.md", content: "# ADR\n", executable: false },
      { path: "scripts/open-threads", content: "#!/bin/sh\necho threads\n", executable: true },
      { path: "scripts/prose-lint", content: "#!/bin/sh\n", executable: true },
      { path: "scripts/prose-lint.d/patterns", content: "rule x ## hint\n", executable: false },
    ]);
  });

  it("reads the paths from the top of the checkout when cwd is a directory in it", () => {
    const dir = repo();
    expect(readSeedFiles(join(dir, "scripts"), "origin/main")).toEqual(readSeedFiles(dir, "origin/main"));
  });

  it("fails with a clear message when the checkout has no origin/main", () => {
    const dir = repo({ origin: false });
    expect(() => readSeedFiles(dir, "origin/main")).toThrow(
      `the checkout at ${realpathSync(dir)} has no origin/main: run git fetch --unshallow origin in a shallow clone, else git fetch origin, then run the seed again`,
    );
  });

  it("names git fetch --unshallow when a shallow clone has no commit of the ref", () => {
    const dir = repo();
    const first = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir }).toString().trim();
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "second"], { cwd: dir });
    const clone = tempDir();
    execFileSync("git", ["clone", "-q", "--depth", "1", `file://${dir}`, clone], { stdio: "pipe" });
    expect(() => readSeedFiles(clone, first)).toThrow(`has no ${first}: run git fetch --unshallow origin in a shallow clone`);
  });

  it("with no BUNDLE_SEED_FILE and no export file, reads the pinned commit; with BUNDLE_SEED_FILE, fails when the file does not exist", () => {
    const dir = realpathSync(repo());
    // The temp repo has no pinned commit: the error shows that the seed reads it.
    for (const file of [undefined, ""]) expect(() => readSeedSource(dir, file)).toThrow(`the checkout at ${dir} has no ${SEED_COMMIT}`);
    expect(() => readSeedSource(dir, "/typo.json")).toThrow("/typo.json does not exist");
    expect(() => readSeedSource(dir, SEED_FILE)).toThrow(`${join(dir, SEED_FILE)} does not exist`);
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
    expect(() => readSeedFiles(dir, "origin/main")).toThrow(/LINK\.md .* has the mode 120000/);
  });

  // SEED_COMMIT of this checkout: the files of the seed of a new stack with no export file.
  it("reads the pinned commit by default: a commit of the history of HEAD with the instruction files", () => {
    execFileSync("git", ["merge-base", "--is-ancestor", SEED_COMMIT, "HEAD"], { cwd: checkout });
    const source = readSeedFiles(checkout);
    expect(source.from).toBe(`commit ${SEED_COMMIT}`);
    const paths = source.files.map((f) => f.path);
    expect(paths).toEqual(expect.arrayContaining(["docs/skills/handoff-pr/SKILL.md", "docs/agents/runner-tools.md", "scripts/open-threads", "scripts/prose-lint"]));
    for (const prefix of ["docs/skills/", "docs/agents/", "scripts/prose-lint.d/"]) expect(paths.some((p) => p.startsWith(prefix)), prefix).toBe(true);
    // git has it at docs/host-services.md.
    expect(paths).not.toContain("docs/agents/host-services.md");
  });

  // When it fails, a commit after SEED_COMMIT adds or changes an instruction file in git: move SEED_COMMIT to the last
  // such commit of main. A deletion does not count: git does not keep the files. git keeps scripts/prose-lint for CI
  // and the hook, and has each path of SEED_EXCLUDED at another path.
  it("pins SEED_COMMIT at the last commit that adds or changes an instruction file in git", () => {
    const paths = [
      ...SEED_PATHS.filter((p) => p !== "scripts/prose-lint"),
      ...SEED_EXCLUDED.map((p) => `:(exclude)${p}`),
    ];
    // Only the first parents: a merge shows the change of its branch against main. A walk of each branch commit takes
    // about 10 times as long, and under the load of a full run it took more than the timeout.
    const after = execFileSync(
      "git",
      ["log", "--first-parent", "--full-history", "--diff-filter=AMR", "--format=%H", `${SEED_COMMIT}..HEAD`, "--", ...paths],
      { cwd: checkout },
    ).toString();
    expect(after.split("\n").filter(Boolean)).toEqual([]);
  });

  it("seeds each file that a seeded script reads under its own directory", () => {
    const { files: seeded } = readSeedFiles(checkout);
    const paths = new Set(seeded.map((f) => f.path));
    const scripts = seeded.filter((f) => f.executable);
    expect(scripts.map((f) => f.path)).toEqual(expect.arrayContaining(["scripts/open-threads", "scripts/prose-lint"]));
    const reads: string[] = [];
    for (const script of scripts) {
      const dir = script.path.slice(0, script.path.lastIndexOf("/"));
      for (const [, rel] of script.content.matchAll(/\$here\/([\w.*\/-]+)/g)) reads.push(`${dir}/${rel}`);
    }
    expect(reads).toEqual(expect.arrayContaining(["scripts/prose-lint.d/patterns", "scripts/prose-lint.d/comments-ts.awk", "scripts/prose-lint.d/comments-sh.awk"]));
    for (const path of reads) expect(paths.has(path), path).toBe(true);
    // Each extractor of the comments-*.awk glob in the docs of prose-lint.
    const awk = execFileSync("git", ["ls-tree", "-r", "--name-only", SEED_COMMIT, "--", "scripts/prose-lint.d"], { cwd: checkout })
      .toString()
      .split("\n")
      .filter((p) => /^scripts\/prose-lint\.d\/comments-[^/]*\.awk$/.test(p));
    expect(awk.length).toBeGreaterThan(0);
    for (const path of awk) expect(paths.has(path), path).toBe(true);
  });

  it("gives a copy of scripts/prose-lint that runs from the seeded files only, and finds a hit", () => {
    const { files: seeded } = readSeedFiles(checkout);
    const dir = tempDir();
    for (const file of seeded) {
      mkdirSync(join(dir, file.path, ".."), { recursive: true });
      writeFileSync(join(dir, file.path), file.content);
      chmodSync(join(dir, file.path), file.executable ? 0o755 : 0o644);
    }
    writeFileSync(join(dir, "note.md"), "Speed is the point.\n");
    writeFileSync(join(dir, "code.ts"), "// Speed is the point.\nconst a = 1;\n");
    const run = spawnSync(join(dir, "scripts/prose-lint"), ["note.md", "code.ts"], { cwd: dir, encoding: "utf8" });
    expect(run.stderr).toBe("");
    expect(run.status).toBe(1);
    expect(run.stdout).toContain("note.md:1: is-the-point");
    expect(run.stdout).toContain("code.ts:1: is-the-point");
  });

  it("writes bundle wt version 1 and sets it as the bundle of WT; a second seed does nothing", async () => {
    const { client, app } = await setup();
    const writer = writerOf(app);
    const dir = repo();
    const seed = () => seedBundle({ client, writer, read: () => readSeedFiles(dir, "origin/main") });
    expect(await seed()).toBe("seeded");
    const version = await client.teams.bundle("WT");
    const source = readSeedFiles(dir, "origin/main");
    expect(version).toMatchObject({ bundle: "wt", number: 1, note: `Seed from ${source.from}` });
    expect(version.note).toMatch(/^Seed from origin\/main [0-9a-f]{40}$/);
    expect(version.files).toEqual(source.files);
    expect(version.files.filter((f) => f.executable).map((f) => f.path)).toEqual(["scripts/open-threads", "scripts/prose-lint"]);
    expect(await seed()).toBe("exists");
    expect(await client.bundles.versions("wt")).toHaveLength(1);
  });

  it("finishes a bundle wt with no version, and leaves a bundle wt with a version as it is", async () => {
    const { client, app } = await setup();
    const writer = writerOf(app);
    await writer.create({ name: "wt" });
    const dir = repo();
    expect(await seedBundle({ client, writer, read: () => readSeedFiles(dir, "origin/main") })).toBe("seeded");
    expect((await client.teams.bundle("WT")).number).toBe(1);
    await writer.create({ name: "light" });
    await writer.write("light", { base: null, note: "", files });
    await writer.setTeam("WT", { bundle: "light" });
    expect(await seedBundle({ client, writer, read: () => readSeedFiles(dir, "origin/main") })).toBe("exists");
    expect((await client.teams.bundle("WT")).bundle).toBe("light");
  });

  it("a seed that writes version 1 of a bundle wt with no version keeps a team that has another bundle", async () => {
    const { client, app } = await setup();
    const writer = writerOf(app);
    await writer.create({ name: "light" });
    await writer.write("light", { base: null, note: "", files });
    await writer.setTeam("WT", { bundle: "light" });
    await writer.create({ name: "wt" });
    const dir = repo();
    expect(await seedBundle({ client, writer, read: () => readSeedFiles(dir, "origin/main") })).toBe("seeded");
    expect(await client.bundles.versions("wt")).toHaveLength(1);
    expect((await client.teams.bundle("WT")).bundle).toBe("light");
  });

  it("sets the team on a seed after a seed that stopped after the write, and keeps a team that has another bundle", async () => {
    const { client, app, call } = await setup();
    const writer = writerOf(app);
    const dir = repo();
    const broken = { ...writer, setTeam: () => Promise.reject(new Error("the seed stopped")) };
    await expect(seedBundle({ client, writer: broken, read: () => readSeedFiles(dir, "origin/main") })).rejects.toThrow("the seed stopped");
    expect((await call("GET", "/teams/WT/bundle")).status).toBe(404);
    expect(await seedBundle({ client, writer, read: () => readSeedFiles(dir, "origin/main") })).toBe("exists");
    expect(await client.teams.bundle("WT")).toMatchObject({ bundle: "wt", number: 1 });
    expect(await client.bundles.versions("wt")).toHaveLength(1);
    await writer.create({ name: "light" });
    await writer.write("light", { base: null, note: "", files });
    await writer.setTeam("WT", { bundle: "light" });
    expect(await seedBundle({ client, writer, read: () => readSeedFiles(dir, "origin/main") })).toBe("exists");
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
    const dir = repo();
    expect(await seedBundle({ client: staleFirstList(client, []), writer, read: () => readSeedFiles(dir, "origin/main") })).toBe("seeded");
    expect(await client.teams.bundle("WT")).toMatchObject({ bundle: "wt", number: 1 });
  });

  it("writes no version when another seed wrote version 1 after the list (write 409), and sets the team", async () => {
    const { client, app } = await setup();
    const writer = writerOf(app);
    await writer.create({ name: "wt" });
    await writer.write("wt", { base: null, note: "other seed", files });
    const dir = repo();
    const stale = [{ name: "wt", current: null, files: 0, skills: [], teams: [] }];
    expect(await seedBundle({ client: staleFirstList(client, stale), writer, read: () => readSeedFiles(dir, "origin/main") })).toBe("exists");
    expect(await client.bundles.versions("wt")).toHaveLength(1);
    expect(await client.teams.bundle("WT")).toMatchObject({ bundle: "wt", number: 1, note: "other seed" });
  });

  it("does not read the files when bundle wt has a version", async () => {
    const { client, app } = await setup();
    const writer = writerOf(app);
    await writer.create({ name: "wt" });
    await writer.write("wt", { base: null, note: "", files });
    const read = () => {
      throw new Error("the seed read the files");
    };
    expect(await seedBundle({ client, writer, read })).toBe("exists");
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

describe("the handoff files of a version (ADR 0031, ADR 0034)", () => {
  // The default handoff files of the runner, and the skills that its table loads.
  const handoff = readdirSync(join(import.meta.dirname, "../../runner/src/handoff"))
    .filter((name) => name.endsWith(".md") || name === "shapes.json")
    .map((name) => ({ path: `handoff/${name}`, content: readFileSync(join(import.meta.dirname, "../../runner/src/handoff", name), "utf8"), executable: false }));
  const skills = ["grill-pr", "grill-pr-review", "proof-pr"].map((name) => ({ path: `docs/skills/${name}/SKILL.md`, content: "# skill\n", executable: false }));

  it("a write with handoff files that pass the checks gives 201", async () => {
    const { call } = await setup();
    await call("POST", "/bundles", { name: "wt" });
    expect((await call("POST", "/bundles/wt/versions", { base: null, note: "", files: [...handoff, ...skills] })).status).toBe(201);
  });

  it("a write whose handoff files fail a check gives 400 that names it, and makes no version", async () => {
    const { call } = await setup();
    await call("POST", "/bundles", { name: "wt" });
    const table = JSON.parse(handoff.find((f) => f.path === "handoff/shapes.json")!.content);
    const withTable = (t: unknown) => handoff.map((f) => (f.path === "handoff/shapes.json" ? { ...f, content: JSON.stringify(t) } : f));
    const cases: [typeof handoff, RegExp][] = [
      [handoff.filter((f) => f.path !== "handoff/full-review.md"), /the block handoff\/full-review\.md is missing/],
      [handoff.map((f) => (f.path === "handoff/close.md" ? { ...f, content: "{{sha}}" } : f)), /unknown placeholder \{\{sha\}\}/],
      [withTable({ ...table, rules: { ...table.rules, proof: [{ when: ["tiny"], value: "output", reason: "jev" }, ...table.rules.proof] } }), /rules\.proof\.0\.when\.0/],
      [withTable({ ...table, rules: { ...table.rules, review: table.rules.review.slice(0, -1) } }), /the last review rule has a condition/],
      [
        withTable({ ...table, rules: { ...table.rules, review: table.rules.review.map((r: { reason: string }) => (r.reason === "size" ? { when: ["output"], value: "skim", reason: "size" } : r)) } }),
        /gives the reason size also when small does not hold: size needs output and small/,
      ],
      [
        withTable({ ...table, rules: { ...table.rules, review: table.rules.review.map((r: { reason: string; when: string[] }) => (r.reason === "merge" && r.when.length === 1 ? { ...r, when: ["range"] } : r)) } }),
        /gives the reason merge also when merge does not hold: merge needs merge/,
      ],
      [withTable({ ...table, reviews: { ...table.reviews, skim: { ...table.reviews.skim, skills: [] } } }), /the block handoff\/output-proof\.md calls \/proof-pr, which the skim review does not load/],
      [handoff.map((f) => (f.path === "handoff/light-review.md" ? { ...f, content: "Run `/grill-pr` on PR #{{pr}}." } : f)), /the block handoff\/light-review\.md calls \/grill-pr, which the light review does not load/],
    ];
    for (const [files, error] of cases) {
      const res = await call("POST", "/bundles/wt/versions", { base: null, note: "", files: [...files, ...skills] });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(error);
    }
    const noSkill = await call("POST", "/bundles/wt/versions", { base: null, note: "", files: [...handoff, ...skills.filter((s) => !s.path.includes("/grill-pr/"))] });
    expect(noSkill.status).toBe(400);
    expect(noSkill.body.error).toMatch(/loads the skill grill-pr, which the bundle does not have/);
    expect((await call("GET", "/bundles/wt/versions")).body).toEqual([]);
  });
});

describe("bundle:handoff (WT-949)", () => {
  const skills = ["grill-pr", "grill-pr-review", "proof-pr"].map((name) => ({ path: `docs/skills/${name}/SKILL.md`, content: "# skill\n", executable: false }));

  it("adds the default handoff files to the current version as a new version, and adds them once", async () => {
    const { call, client, app } = await setup();
    await call("POST", "/bundles", { name: "wt" });
    await call("POST", "/bundles/wt/versions", { base: null, note: "", files: skills });
    const read = () => readHandoffFiles(join(import.meta.dirname, "../../.."));
    const writer = writerOf(app);
    expect(await addHandoffFiles({ client, writer, read })).toEqual({ added: read().length });
    const version = await client.bundles.version("wt", 2);
    expect(version.files.map((f) => f.path)).toEqual([...skills, ...read()].map((f) => f.path).sort());
    expect(version.files.map((f) => f.path)).toContain("handoff/shapes.json");
    expect(await addHandoffFiles({ client, writer, read })).toBe("exists");
    expect((await call("GET", "/bundles/wt/versions")).body).toHaveLength(2);
  });

  it("fails for a bundle with no version", async () => {
    const { call, client, app } = await setup();
    await call("POST", "/bundles", { name: "wt" });
    await expect(addHandoffFiles({ client, writer: writerOf(app), read: () => [] })).rejects.toThrow("bundle wt has no version");
  });
});
