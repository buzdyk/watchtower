import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ApiRequestError, type BundleFile, createBundleWriter } from "@watchtower/contract";
import { fixtureHandoffFiles } from "../../contract/src/handoff-fixture.ts";
import { importBundle, importLine, readImportSource } from "../src/bundle-import.ts";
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

  it("fails with the directory when BUNDLE_DIR does not exist or has no file", () => {
    const top = checkout([]);
    expect(() => readImportSource(top, undefined)).toThrow(`${join(top, STARTER_DIR)} is not a directory (ENOENT)`);
    expect(() => readImportSource(top, "/typo")).toThrow("/typo is not a directory (ENOENT)");
    mkdirSync(join(top, "empty/docs"), { recursive: true });
    expect(() => readImportSource(top, "empty")).toThrow(`${join(top, "empty")} has no file`);
  });

  it("writes a new version on the current version when the files differ, without a file that the directory lacks", async () => {
    const extra = { path: "docs/agents/old.md", content: "old\n", executable: false };
    const { client, writer } = await withVersion([{ ...skill, content: "# Old\n" }, script, extra]);
    const result = await importBundle({ client, writer, bundle: "wt", source: SOURCE, commit: COMMIT });
    expect(result).toEqual({ result: "written", number: 2 });
    const version = await client.bundles.version("wt", 2);
    expect(version.note).toBe("Import from bundles/starter/ at commit abc1234");
    expect(version.files).toEqual(SOURCE.files);
    expect(importLine("wt", result, SOURCE, COMMIT)).toBe("bundle: wt version 2 from bundles/starter/ at commit abc1234");
  });

  it("writes no version when the files are equal to the files of the current version", async () => {
    const { client, writer } = await withVersion([script, skill]);
    const result = await importBundle({ client, writer, bundle: "wt", source: SOURCE, commit: COMMIT });
    expect(result).toEqual({ result: "equal", number: 1 });
    expect(await client.bundles.versions("wt")).toHaveLength(1);
    expect(importLine("wt", result, SOURCE, COMMIT)).toBe("bundle: wt version 1 has the files of bundles/starter/, no new version");
  });

  it("writes version 1 of a bundle with no version", async () => {
    const { client, app } = await setup();
    const writer = writerOf(app);
    await writer.create({ name: "light" });
    expect(await importBundle({ client, writer, bundle: "light", source: SOURCE, commit: COMMIT })).toEqual({ result: "written", number: 1 });
    expect((await client.bundles.version("light", 1)).files).toEqual(SOURCE.files);
  });

  it("fails with the name when no bundle has it, and creates no bundle", async () => {
    const { client, app } = await setup();
    await expect(importBundle({ client, writer: writerOf(app), bundle: "typo", source: SOURCE, commit: COMMIT })).rejects.toThrow("no bundle has the name typo");
    expect(await client.bundles.list()).toEqual([]);
  });

  it("fails with the issues of the api when it refuses the version, and writes no version", async () => {
    const { client, writer } = await withVersion();
    const files = fixtureHandoffFiles().filter((f) => f.path !== "handoff/full-review.md");
    const failed = importBundle({ client, writer, bundle: "wt", source: { ...SOURCE, files }, commit: COMMIT });
    await expect(failed).rejects.toThrow(/the handoff files fail the checks: .*the block handoff\/full-review\.md is missing/);
    expect(await client.bundles.versions("wt")).toHaveLength(1);
  });

  it("says to run it again when another write came after the read (409)", async () => {
    const { client, writer } = await withVersion();
    // The list is from before the write of version 1.
    const stale = { bundles: { ...client.bundles, list: () => Promise.resolve([{ name: "wt", current: null, files: 0, skills: [], teams: [] }]) } };
    await expect(importBundle({ client: stale, writer, bundle: "wt", source: SOURCE, commit: COMMIT })).rejects.toThrow(
      "another write of bundle wt came after the read (the current version of bundle wt is 1): run the import again",
    );
    expect(await client.bundles.versions("wt")).toHaveLength(1);
  });

  it("gives the error of the api to a team token (403)", async () => {
    const { client } = await withVersion([skill]);
    const refused = new ApiRequestError(403, { error: "only the global token writes bundles" });
    const failed = importBundle({ client, writer: { write: () => Promise.reject(refused) }, bundle: "wt", source: SOURCE, commit: COMMIT });
    await expect(failed).rejects.toBe(refused);
  });
});
