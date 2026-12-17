import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ApiRequestError, type BundleFile, createBundleWriter } from "@watchtower/contract";
import { fixtureHandoffFiles } from "../../contract/src/handoff-fixture.ts";
import { checkoutDirty, fileChanges, forceOf, importBundle, importError, importLine, importNote, type ImportResult, readImportSource } from "../src/bundle-import.ts";
import { STARTER_DIR } from "../src/starter-bundle.ts";
import { setup, TOKEN } from "./helpers.ts";

const skill = { path: "docs/skills/handoff-pr/SKILL.md", content: "# Handoff\n", executable: false };
const script = { path: "scripts/open-threads", content: "#!/bin/sh\n", executable: true };
// The files of the checkout that each import adds.
const lint = { path: "scripts/prose-lint", content: "#!/bin/sh\n# lint\n", executable: true };
const patterns = { path: "scripts/prose-lint.d/patterns", content: "utilize\n", executable: false };

// A bundle writer on the app.
const writerOf = (app: Awaited<ReturnType<typeof setup>>["app"]) =>
  createBundleWriter({
    baseUrl: "http://watchtower.test",
    token: TOKEN,
    fetch: ((input: RequestInfo | URL, init?: RequestInit) =>
      Promise.resolve(app.request(input instanceof Request ? input : String(input), init))) as typeof fetch,
  });

describe("bundle:import", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const write = (top: string, dir: string, files: BundleFile[]) => {
    for (const file of files) {
      const path = join(top, dir, file.path);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, file.content, { mode: file.executable ? 0o755 : 0o644 });
    }
  };
  // A checkout with scripts/prose-lint, its rules, and the files in the starter directory. A plain directory, not a
  // git checkout.
  const checkout = (files: BundleFile[] = [skill, script]) => {
    const top = realpathSync(mkdtempSync(join(tmpdir(), "bundle-import-")));
    dirs.push(top);
    write(top, ".", [lint, patterns]);
    write(top, STARTER_DIR, files);
    return top;
  };

  const SOURCE = { from: "bundles/starter/", files: [skill, script] };
  const COMMIT = "abc1234";
  const API = "http://localhost:8100";
  // The inputs of an import with no change out of the commit and no force.
  const INPUT = { bundle: "wt", source: SOURCE, commit: COMMIT, dirty: false, force: false };
  const line = (result: ImportResult, dirty = false) => importLine({ bundle: "wt", result, source: SOURCE, commit: COMMIT, dirty, api: API });
  // A store with bundle wt at version 1 of the files.
  const withVersion = async (files: BundleFile[] = SOURCE.files) => {
    const ctx = await setup();
    const writer = writerOf(ctx.app);
    await writer.create({ name: "wt" });
    await writer.write("wt", { base: null, note: "first", files });
    return { ...ctx, writer };
  };

  it("reads the files of the directory with their executable bit, plus scripts/prose-lint and its rules of the checkout", () => {
    const top = checkout();
    for (const dir of [undefined, "", STARTER_DIR, `${STARTER_DIR}/`, join(top, STARTER_DIR)]) {
      expect(readImportSource(top, dir)).toEqual({ from: "bundles/starter/", files: [skill, script, lint, patterns] });
    }
    write(top, "other", [skill, { ...lint, content: "#!/bin/sh\n# of the directory\n" }]);
    const other = readImportSource(top, "other");
    expect(other.from).toBe("other/");
    expect(other.files.map((f) => [f.path, f.content])).toEqual([
      [skill.path, skill.content],
      [lint.path, "#!/bin/sh\n# of the directory\n"],
      [patterns.path, patterns.content],
    ]);
  });

  it("fails with the directory when BUNDLE_DIR does not exist or has no file, and with the checkout when it has no scripts/prose-lint", () => {
    const top = checkout([]);
    expect(() => readImportSource(top, undefined)).toThrow(`${join(top, STARTER_DIR)} is not a directory (ENOENT)`);
    expect(() => readImportSource(top, "/typo")).toThrow("/typo is not a directory (ENOENT)");
    expect(() => readImportSource(top, lint.path)).toThrow(`${join(top, lint.path)} is not a directory (ENOTDIR)`);
    mkdirSync(join(top, "empty/docs"), { recursive: true });
    expect(() => readImportSource(top, "empty")).toThrow(`${join(top, "empty")} has no file`);
    write(top, "other", [skill]);
    const missing = (code: string) => `the checkout at ${top} has no scripts/prose-lint with scripts/prose-lint.d/ (${code})`;
    rmSync(join(top, "scripts/prose-lint.d"), { recursive: true });
    expect(() => readImportSource(top, "other")).toThrow(missing("ENOENT"));
    rmSync(join(top, lint.path));
    expect(() => readImportSource(top, "other")).toThrow(missing("ENOENT"));
  });

  // The error of a file read is not the error of a missing directory. Root reads each file.
  it.skipIf(process.getuid?.() === 0)("gives the error of a file that it cannot read, with the path of the file", () => {
    const top = checkout();
    chmodSync(join(top, STARTER_DIR, skill.path), 0o000);
    expect(() => readImportSource(top, undefined)).toThrow(`EACCES: permission denied, open '${join(top, STARTER_DIR, skill.path)}'`);
    chmodSync(join(top, STARTER_DIR, skill.path), 0o644);
    chmodSync(join(top, patterns.path), 0o000);
    expect(() => readImportSource(top, undefined)).toThrow(`EACCES: permission denied, open '${join(top, patterns.path)}'`);
  });

  it("says that the files can differ from the commit when git status prints a line, or the directory is outside the checkout", () => {
    const asked: string[][] = [];
    const status = (out: string) => (paths: string[]) => (asked.push(paths), out);
    const rows: [string | undefined, string, boolean][] = [
      [undefined, "", false],
      [undefined, "\n", false],
      ["other", " M other/a.md\n", true],
      [".", "?? scripts/prose-lint.d/new\n", true],
      ["other/", "!! other/ignored.md\n", true],
    ];
    for (const [dir, out, dirty] of rows) expect(checkoutDirty("/top", dir, status(out)), `${dir} ${out}`).toBe(dirty);
    const copies = ["scripts/prose-lint", "scripts/prose-lint.d"];
    expect(asked).toEqual([STARTER_DIR, STARTER_DIR, "other", ".", "other"].map((dir) => [dir, ...copies]));
    // A directory outside the checkout: no git status.
    const none = () => {
      throw new Error("git status ran");
    };
    for (const dir of ["/elsewhere", "../sibling"]) expect(checkoutDirty("/top", dir, none), dir).toBe(true);
  });

  it("counts the files that the new files add, change and remove", () => {
    const other = { path: "docs/agents/old.md", content: "old\n", executable: false };
    const rows: [string, BundleFile[], { added: number; changed: number; removed: number }][] = [
      ["equal", [skill, script], { added: 0, changed: 0, removed: 0 }],
      ["order only", [script, skill], { added: 0, changed: 0, removed: 0 }],
      ["removed only", [skill], { added: 0, changed: 0, removed: 1 }],
      ["added only", [skill, script, other], { added: 1, changed: 0, removed: 0 }],
      ["content only", [{ ...skill, content: "# New\n" }, script], { added: 0, changed: 1, removed: 0 }],
      ["executable only", [skill, { ...script, executable: false }], { added: 0, changed: 1, removed: 0 }],
      ["another path", [skill, { ...script, path: "scripts/other" }], { added: 1, changed: 0, removed: 1 }],
      ["no file", [], { added: 0, changed: 0, removed: 2 }],
    ];
    for (const [name, next, counts] of rows) expect(fileChanges([skill, script], next), name).toEqual(counts);
  });

  it("forces only with FORCE=1", () => {
    for (const value of [undefined, "", "0", "false", "true", "yes", " 1", "1 ", "11"]) expect(forceOf(value), String(value)).toBe(false);
    expect(forceOf("1")).toBe(true);
  });

  it("names the directory, the commit, the changes out of the commit and the api in the note and in each line", () => {
    expect(importNote(SOURCE, COMMIT, false)).toBe("Import from bundles/starter/ at commit abc1234");
    expect(importNote(SOURCE, COMMIT, true)).toBe("Import from bundles/starter/ at commit abc1234, with changes that are not in the commit");
    const written: ImportResult = { result: "written", number: 2 };
    expect(line(written)).toBe("bundle: wt version 2 from bundles/starter/ at commit abc1234, on the api at http://localhost:8100");
    expect(line(written, true)).toBe(
      "bundle: wt version 2 from bundles/starter/ at commit abc1234, with changes that are not in the commit, on the api at http://localhost:8100",
    );
    expect(line({ result: "equal", number: 1 })).toBe("bundle: wt version 1 on the api at http://localhost:8100 has the files of bundles/starter/, no new version");
    expect(line({ result: "refused", number: 3, added: 1, changed: 2, removed: 4 })).toBe(
      "bundle: wt version 3 on the api at http://localhost:8100 is the version in use. The files of bundles/starter/ differ from it: " +
        "1 added, 2 changed, 4 removed. The import wrote no version. To write a new version in its place, run the import again with FORCE=1",
    );
  });

  it("prints each issue of the api on its own line after the error", () => {
    const issues = [
      { path: "files.0.path", message: "a path of a bundle" },
      { path: "files", message: "the handoff files fail the checks" },
    ];
    expect(importError(new ApiRequestError(400, { error: "validation failed", issues }))).toBe(
      "bundle:import: validation failed\n  files.0.path: a path of a bundle\n  files: the handoff files fail the checks",
    );
    expect(importError(new ApiRequestError(403, { error: "only the global token writes bundles" }))).toBe("bundle:import: only the global token writes bundles");
    expect(importError(new Error("no bundle has the name typo"))).toBe("bundle:import: no bundle has the name typo");
    expect(importError("text")).toBe("bundle:import: text");
  });

  // One added, one changed, one removed, and one file with only another executable bit.
  const added = { path: "docs/agents/new.md", content: "new\n", executable: false };
  const extra = { path: "docs/agents/old.md", content: "old\n", executable: false };
  const OLD = [{ ...skill, content: "# Old\n" }, { ...script, executable: false }, extra];
  const NEXT = { ...SOURCE, files: [skill, script, added] };

  it("refuses files that differ from the current version without force, with the counts, and writes no version", async () => {
    const { client, writer } = await withVersion(OLD);
    const result = await importBundle({ ...INPUT, client, writer, source: NEXT });
    expect(result).toEqual({ result: "refused", number: 1, added: 1, changed: 2, removed: 1 });
    expect(await client.bundles.versions("wt")).toHaveLength(1);
    // Only the executable bit differs.
    const bit = await importBundle({ ...INPUT, client, writer, source: { ...SOURCE, files: [OLD[0]!, script, extra] } });
    expect(bit).toEqual({ result: "refused", number: 1, added: 0, changed: 1, removed: 0 });
    expect(await client.bundles.versions("wt")).toHaveLength(1);
  });

  it("with force, writes a new version on the current version when the files differ, without a file that the directory lacks", async () => {
    const { client, writer } = await withVersion(OLD);
    const result = await importBundle({ ...INPUT, client, writer, source: NEXT, dirty: true, force: true });
    expect(result).toEqual({ result: "written", number: 2 });
    const version = await client.bundles.version("wt", 2);
    expect(version.note).toBe("Import from bundles/starter/ at commit abc1234, with changes that are not in the commit");
    expect(version.files).toEqual([added, skill, script]);
  });

  it("writes no version when the files are equal to the files of the current version, with and without force", async () => {
    const { client, writer } = await withVersion([script, skill]);
    for (const force of [false, true]) {
      expect(await importBundle({ ...INPUT, client, writer, force })).toEqual({ result: "equal", number: 1 });
    }
    expect(await client.bundles.versions("wt")).toHaveLength(1);
  });

  it("writes version 1 of a bundle with no version, without force", async () => {
    const { client, app } = await setup();
    const writer = writerOf(app);
    await writer.create({ name: "light" });
    expect(await importBundle({ ...INPUT, client, writer, bundle: "light" })).toEqual({ result: "written", number: 1 });
    const version = await client.bundles.version("light", 1);
    expect([version.note, version.files]).toEqual(["Import from bundles/starter/ at commit abc1234", SOURCE.files]);
  });

  it("fails with the name when no bundle has it, and creates no bundle", async () => {
    const { client, app } = await setup();
    await expect(importBundle({ ...INPUT, client, writer: writerOf(app), bundle: "typo", force: true })).rejects.toThrow("no bundle has the name typo");
    expect(await client.bundles.list()).toEqual([]);
  });

  it("fails with the issues of the api when it refuses the version, and writes no version", async () => {
    const { client, writer } = await withVersion();
    const files = fixtureHandoffFiles().filter((f) => f.path !== "handoff/full-review.md");
    const failed = importBundle({ ...INPUT, client, writer, source: { ...SOURCE, files }, force: true });
    await expect(failed).rejects.toThrow(/the handoff files fail the checks: .*the block handoff\/full-review\.md is missing/);
    expect(await client.bundles.versions("wt")).toHaveLength(1);
  });

  it("says to run it again when another write came after the read (409)", async () => {
    const { client, writer } = await withVersion();
    // The list is from before the write of version 1.
    const stale = { bundles: { ...client.bundles, list: () => Promise.resolve([{ name: "wt", current: null, files: 0, skills: [], teams: [] }]) } };
    await expect(importBundle({ ...INPUT, client: stale, writer })).rejects.toThrow(
      "another write of bundle wt came after the read (the current version of bundle wt is 1): run the import again",
    );
    expect(await client.bundles.versions("wt")).toHaveLength(1);
  });

  // The 403 of the api for a team token, with its reads that pass, is in team-tokens.test.ts: "gives 403 to a team
  // token on the writes of the bundle store, and serves its reads". This row pins only that the error goes to the caller.
  it("gives the error of the api to the caller, for example the 403 of a team token", async () => {
    const { client } = await withVersion([skill]);
    const refused = new ApiRequestError(403, { error: "only the global token writes bundles" });
    const failed = importBundle({ ...INPUT, client, writer: { write: () => Promise.reject(refused) }, force: true });
    await expect(failed).rejects.toBe(refused);
  });
});
