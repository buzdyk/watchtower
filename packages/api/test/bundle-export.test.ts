import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ApiRequestError, ApiTimeoutError, type BundleFile, type Client, createBundleWriter, createClient } from "@watchtower/contract";
import { exportVersion, fetchBundle, SKILLS_MANIFEST, skillsReport, writeSkills } from "../src/bundle-export.ts";
import { readSeedFile, readSeedSource, SEED_FILE, seedBundle } from "../src/bundle-seed.ts";
import { setup, TOKEN } from "./helpers.ts";

// The top of the checkout of this test: its .gitignore and the pinned commit.
const checkout = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: import.meta.dirname }).toString().trim();

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// A git repo with the .gitignore of this checkout and a tracked scripts/prose-lint, as a checkout of watchtower
// after WT-793.
function repo(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "bundle-export-")));
  dirs.push(dir);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
  git("init", "-q", "-b", "main");
  writeFileSync(join(dir, ".gitignore"), readFileSync(join(checkout, ".gitignore")));
  mkdirSync(join(dir, "scripts"));
  writeFileSync(join(dir, "scripts/prose-lint"), "#!/bin/sh\n# the git copy\n", { mode: 0o755 });
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
  return dir;
}

const status = (dir: string) => execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: dir }).toString();
const mode = (path: string) => statSync(path).mode & 0o777;

const v1Files: BundleFile[] = [
  { path: "docs/agents/prose.md", content: "Prose\n", executable: false },
  { path: "docs/skills/adr/SKILL.md", content: "---\nname: adr\n---\n", executable: false },
  { path: "docs/skills/adr/template.md", content: "# Template\n", executable: false },
  { path: "docs/skills/grill-pr/SKILL.md", content: "---\nname: grill-pr\n---\n", executable: false },
  { path: "scripts/open-threads", content: "#!/bin/sh\necho threads\n", executable: true },
  { path: "scripts/prose-lint", content: "#!/bin/sh\n# the bundle copy\n", executable: true },
];
const version = (files: BundleFile[], number = 1) => ({
  id: `v${number}`,
  bundle: "wt",
  number,
  note: "",
  createdAt: "2026-11-13T00:00:00.000Z",
  files,
});

describe("make skills", () => {
  it("writes each file at its path with its mode and links each skill; git status shows no change", () => {
    const dir = repo();
    const result = writeSkills(dir, version(v1Files));
    expect(result.files).toEqual(v1Files.filter((f) => f.path !== "scripts/prose-lint").map((f) => f.path));
    expect(result.links).toEqual([".claude/skills/adr", ".claude/skills/grill-pr"]);
    for (const file of v1Files.filter((f) => f.path !== "scripts/prose-lint")) {
      expect(readFileSync(join(dir, file.path), "utf8")).toBe(file.content);
      expect(mode(join(dir, file.path))).toBe(file.executable ? 0o755 : 0o644);
    }
    expect(readlinkSync(join(dir, ".claude/skills/adr"))).toBe("../../docs/skills/adr");
    expect(readFileSync(join(dir, ".claude/skills/grill-pr/SKILL.md"), "utf8")).toBe("---\nname: grill-pr\n---\n");
    expect(status(dir)).toBe("");
    expect(result.notIgnored).toEqual([]);
  });

  it("does not write a path that git tracks, and prints it as skipped", () => {
    const dir = repo();
    const v = version(v1Files);
    const result = writeSkills(dir, v);
    expect(result.skipped).toEqual(["scripts/prose-lint"]);
    expect(readFileSync(join(dir, "scripts/prose-lint"), "utf8")).toBe("#!/bin/sh\n# the git copy\n");
    expect(skillsReport(v, result)).toEqual([
      "skills: version 1 of bundle wt: 5 files and 2 links",
      "skills: skipped scripts/prose-lint, which git tracks",
    ]);
  });

  it("after a new version, removes the files and links of the last export that it does not have, and touches no other file", () => {
    const dir = repo();
    writeSkills(dir, version(v1Files));
    // Files of the person, not of the export.
    writeFileSync(join(dir, "docs/skills/notes.md"), "mine\n");
    writeFileSync(join(dir, "docs/skills/adr/mine.md"), "mine\n");
    const v2Files = [
      ...v1Files.filter((f) => !f.path.startsWith("docs/skills/adr/") && f.path !== "docs/agents/prose.md"),
      { path: "docs/skills/commit/SKILL.md", content: "---\nname: commit\n---\n", executable: false },
      { path: "scripts/open-threads", content: "#!/bin/sh\necho v2\n", executable: false },
    ].filter((f, i, all) => all.findLastIndex((g) => g.path === f.path) === i);
    const v2 = version(v2Files, 2);
    const result = writeSkills(dir, v2);
    expect(result.removed.sort()).toEqual([".claude/skills/adr", "docs/agents/prose.md", "docs/skills/adr/SKILL.md", "docs/skills/adr/template.md"]);
    expect(existsSync(join(dir, "docs/agents"))).toBe(false);
    expect(lstatSync(join(dir, ".claude/skills/adr"), { throwIfNoEntry: false })).toBeUndefined();
    expect(readFileSync(join(dir, "docs/skills/adr/mine.md"), "utf8")).toBe("mine\n");
    expect(readFileSync(join(dir, "docs/skills/notes.md"), "utf8")).toBe("mine\n");
    expect(readFileSync(join(dir, "scripts/prose-lint"), "utf8")).toBe("#!/bin/sh\n# the git copy\n");
    expect(readlinkSync(join(dir, ".claude/skills/commit"))).toBe("../../docs/skills/commit");
    expect(readFileSync(join(dir, "scripts/open-threads"), "utf8")).toBe("#!/bin/sh\necho v2\n");
    expect(mode(join(dir, "scripts/open-threads"))).toBe(0o644);
    expect(JSON.parse(readFileSync(join(dir, SKILLS_MANIFEST), "utf8"))).toEqual({
      files: v2Files.map((f) => f.path).filter((p) => p !== "scripts/prose-lint"),
      links: [".claude/skills/commit", ".claude/skills/grill-pr"],
    });
    expect(skillsReport(v2, result)).toContain("skills: removed docs/agents/prose.md, which version 2 does not have");
    expect(status(dir)).toBe("");
  });

  it("make skills writes no path outside docs/skills/, docs/agents/ and scripts/, and removes none", () => {
    const dir = repo();
    writeFileSync(join(dir, ".env"), "SECRET=1\n");
    const skill = { path: "docs/skills/adr/SKILL.md", content: "---\nname: adr\n---\n", executable: false };
    const v1 = version([
      { path: ".env", content: "SECRET=bundle\n", executable: false },
      { path: ".git/hooks/pre-commit", content: "#!/bin/sh\necho hook\n", executable: true },
      skill,
    ]);
    const result = writeSkills(dir, v1);
    expect(readFileSync(join(dir, ".env"), "utf8")).toBe("SECRET=1\n");
    expect(existsSync(join(dir, ".git/hooks/pre-commit"))).toBe(false);
    expect(result.outside).toEqual([".env", ".git/hooks/pre-commit"]);
    expect(result.files).toEqual([skill.path]);
    expect(result.links).toEqual([".claude/skills/adr"]);
    expect(skillsReport(v1, result)).toEqual([
      "skills: version 1 of bundle wt: 1 files and 1 links",
      "skills: skipped .env, which is not in docs/skills/, docs/agents/, scripts/",
      "skills: skipped .git/hooks/pre-commit, which is not in docs/skills/, docs/agents/, scripts/",
    ]);
    // A manifest of a make skills before the check, with .env in its files and its links: the next version does not
    // remove .env.
    writeFileSync(join(dir, SKILLS_MANIFEST), JSON.stringify({ files: [".env", skill.path], links: [".claude/skills/adr", ".env"] }));
    const v2Result = writeSkills(dir, version([skill], 2));
    expect(readFileSync(join(dir, ".env"), "utf8")).toBe("SECRET=1\n");
    expect(v2Result.removed).toEqual([]);
    expect(v2Result.removed).not.toContain(".env");
    expect(readlinkSync(join(dir, ".claude/skills/adr"))).toBe("../../docs/skills/adr");
  });

  it("writes no handoff file and does not list it as skipped (ADR 0031)", () => {
    const dir = repo();
    const skill = { path: "docs/skills/adr/SKILL.md", content: "---\nname: adr\n---\n", executable: false };
    const v1 = version([
      { path: ".env", content: "SECRET=bundle\n", executable: false },
      { path: "handoff/close.md", content: "Close PR #{{pr}}.\n", executable: false },
      skill,
    ]);
    const result = writeSkills(dir, v1);
    expect(existsSync(join(dir, "handoff/close.md"))).toBe(false);
    expect(result.outside).toEqual([".env"]);
    expect(skillsReport(v1, result).filter((line) => line.includes("handoff/"))).toEqual([]);
  });

  it("names each written path that git does not ignore", () => {
    const dir = repo();
    const v = version([...v1Files, { path: "scripts/new", content: "x\n", executable: false }]);
    const result = writeSkills(dir, v);
    expect(result.notIgnored).toEqual(["scripts/new"]);
    expect(skillsReport(v, result)).toContain("skills: warning, git does not ignore scripts/new");
  });

  it("fails and writes no file when a link path is not a link", () => {
    const dir = repo();
    mkdirSync(join(dir, ".claude/skills/adr"), { recursive: true });
    expect(() => writeSkills(dir, version(v1Files))).toThrow(".claude/skills/adr is not a link: remove it, then run make skills again");
    expect(existsSync(join(dir, "docs"))).toBe(false);
    expect(existsSync(join(dir, SKILLS_MANIFEST))).toBe(false);
  });

  it("replaces a file of the last version with a directory of the new version, and the reverse", () => {
    const dir = repo();
    const file = (path: string, content = `${path}\n`): BundleFile => ({ path, content, executable: false });
    writeSkills(dir, version([file("docs/agents/a"), file("docs/agents/b/c"), file("docs/agents/b/d/e")]));
    const v2 = version([file("docs/agents/a/x"), file("docs/agents/b")], 2);
    const result = writeSkills(dir, v2);
    expect(readFileSync(join(dir, "docs/agents/a/x"), "utf8")).toBe("docs/agents/a/x\n");
    expect(readFileSync(join(dir, "docs/agents/b"), "utf8")).toBe("docs/agents/b\n");
    expect(result.removed.sort()).toEqual(["docs/agents/a", "docs/agents/b/c", "docs/agents/b/d/e"]);
    expect(readdirSync(join(dir, "docs/agents"), { recursive: true }).sort()).toEqual(["a", "a/x", "b"]);
    // And back: a third run does not fail the same way.
    writeSkills(dir, version([file("docs/agents/a"), file("docs/agents/b/c")], 3));
    expect(readdirSync(join(dir, "docs/agents"), { recursive: true }).sort()).toEqual(["a", "b", "b/c"]);
    expect(status(dir)).toBe("");
  });

  it("fails with the path and changes no file when a file path is a directory or a parent is a file that are not of the last version", () => {
    const dir = repo();
    writeSkills(dir, version(v1Files));
    const manifest = readFileSync(join(dir, SKILLS_MANIFEST), "utf8");
    // A directory of the person at a file path of the version.
    mkdirSync(join(dir, "docs/agents/new.md"));
    writeFileSync(join(dir, "docs/agents/new.md/mine"), "mine\n");
    const v2 = version([...v1Files.slice(1), { path: "docs/agents/new.md", content: "new\n", executable: false }], 2);
    expect(() => writeSkills(dir, v2)).toThrow("docs/agents/new.md is a directory, and version 2 has a file there: remove it, then run make skills again");
    // A file of the person at a parent of a file path of the version.
    rmSync(join(dir, "docs/agents/new.md"), { recursive: true });
    writeFileSync(join(dir, "docs/skills/new"), "mine\n");
    const v3 = version([...v1Files.slice(1), { path: "docs/skills/new/SKILL.md", content: "new\n", executable: false }], 3);
    expect(() => writeSkills(dir, v3)).toThrow("docs/skills/new is not a directory, and version 3 has docs/skills/new/SKILL.md in it: remove it, then run make skills again");
    // No removal, no write, no temp file.
    expect(readFileSync(join(dir, "docs/agents/prose.md"), "utf8")).toBe("Prose\n");
    expect(readFileSync(join(dir, "docs/skills/new"), "utf8")).toBe("mine\n");
    expect(readFileSync(join(dir, SKILLS_MANIFEST), "utf8")).toBe(manifest);
    expect(readdirSync(dir, { recursive: true }).filter((p) => String(p).endsWith(".tmp-skills"))).toEqual([]);
  });

  it("removes the temp file when the rename fails", () => {
    const dir = repo();
    // A directory with a file in it at the path of the manifest: the rename of the manifest fails.
    mkdirSync(join(dir, SKILLS_MANIFEST, "x"), { recursive: true });
    expect(() => writeSkills(dir, version(v1Files))).toThrow();
    expect(existsSync(join(dir, `${SKILLS_MANIFEST}.tmp-skills`))).toBe(false);
    expect(status(dir)).toBe("");
  });

  it("writes the manifest through a temp file, and warns when the manifest is not JSON", () => {
    const dir = repo();
    writeSkills(dir, version(v1Files));
    writeFileSync(join(dir, SKILLS_MANIFEST), '{"files": ["docs/agents/pro');
    const v2 = version(v1Files.slice(1), 2);
    const result = writeSkills(dir, v2);
    expect(skillsReport(v2, result).at(-1)).toMatch(
      /^skills: warning, \.bundles\/skills\.json is not JSON \(.+\): the files of the last make skills that the version does not have stay$/,
    );
    expect(result.removed).toEqual([]);
    expect(JSON.parse(readFileSync(join(dir, SKILLS_MANIFEST), "utf8")).files).toEqual(v1Files.slice(1, -1).map((f) => f.path));
    expect(existsSync(join(dir, `${SKILLS_MANIFEST}.tmp-skills`))).toBe(false);
    // With no manifest, no warning.
    rmSync(join(dir, SKILLS_MANIFEST));
    expect(writeSkills(dir, v2).warnings ?? []).toEqual([]);
  });

  it("replaces a link at a file path, and does not write through it", () => {
    const dir = repo();
    const outside = join(mkdtempSync(join(tmpdir(), "bundle-export-outside-")), "outside.md");
    dirs.push(join(outside, ".."));
    writeFileSync(outside, "outside\n");
    mkdirSync(join(dir, "docs/agents"), { recursive: true });
    symlinkSync(outside, join(dir, "docs/agents/prose.md"));
    writeSkills(dir, version(v1Files));
    expect(readFileSync(outside, "utf8")).toBe("outside\n");
    expect(lstatSync(join(dir, "docs/agents/prose.md")).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(dir, "docs/agents/prose.md"), "utf8")).toBe("Prose\n");
  });

  it("does not remove a path of the last make skills that git tracks now", () => {
    const dir = repo();
    writeSkills(dir, version(v1Files));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
    git("add", "-f", "docs/agents/prose.md");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "track prose.md");
    const result = writeSkills(dir, version(v1Files.slice(1), 2));
    expect(result.removed).toEqual([]);
    expect(readFileSync(join(dir, "docs/agents/prose.md"), "utf8")).toBe("Prose\n");
  });

  it("fails with the reason when the team has no bundle, or the api does not answer", async () => {
    const { client } = await setup();
    await expect(fetchBundle(client, "http://watchtower.test")).rejects.toThrow("team WT has no bundle, or its bundle has no version: make up seeds it");
    const down = createClient({ baseUrl: "http://127.0.0.1:1", fetch: () => Promise.reject(new TypeError("fetch failed")) });
    await expect(fetchBundle(down, "http://127.0.0.1:1")).rejects.toThrow("the api at http://127.0.0.1:1 did not answer: fetch failed. Start the stack with make up");
  });

  it("names the status of an api error, and the time of a timeout", async () => {
    const failing = (err: Error) => ({ teams: { bundle: () => Promise.reject(err) } }) as unknown as Pick<Client, "teams">;
    await expect(fetchBundle(failing(new ApiRequestError(500, { error: "boom" })), "http://api.test")).rejects.toThrow(
      "GET /teams/WT/bundle of the api at http://api.test gave 500: boom",
    );
    await expect(fetchBundle(failing(new ApiTimeoutError(30_000)), "http://api.test")).rejects.toThrow("the api at http://api.test did not answer in 30 s");
  });
});

describe("make bundle-export and bundle:seed", () => {
  const writerOf = (app: Awaited<ReturnType<typeof setup>>["app"]) =>
    createBundleWriter({
      baseUrl: "http://watchtower.test",
      token: TOKEN,
      fetch: ((input: RequestInfo | URL, init?: RequestInit) =>
        Promise.resolve(app.request(input instanceof Request ? input : String(input), init))) as typeof fetch,
    });

  it("exports the current version, and a seed from the file on an empty store gives version 1 with the same files and modes", async () => {
    const old = await setup();
    const oldWriter = writerOf(old.app);
    await oldWriter.create({ name: "wt" });
    await oldWriter.write("wt", { base: null, note: "first", files: v1Files.slice(0, 2) });
    await oldWriter.write("wt", { base: 1, note: "second", files: v1Files });
    await oldWriter.setTeam("WT", { bundle: "wt" });
    const dir = repo();
    const current = await fetchBundle(old.client, "http://watchtower.test");
    exportVersion(current, join(dir, SEED_FILE));
    expect(JSON.parse(readFileSync(join(dir, SEED_FILE), "utf8"))).toEqual(current);
    expect(status(dir)).toBe("");

    const { client, app } = await setup();
    expect(await seedBundle({ client, writer: writerOf(app), read: () => readSeedSource(dir, undefined) })).toBe("seeded");
    const seeded = await client.teams.bundle("WT");
    expect(seeded).toMatchObject({ bundle: "wt", number: 1, note: "Seed from .bundles/wt.json, version 2 of bundle wt" });
    expect(seeded.files).toEqual(current.files);
  });

  it("reads BUNDLE_SEED_FILE from the top of the checkout when it is relative, and as it is when it is absolute", () => {
    const dir = repo();
    const v = version(v1Files, 3);
    exportVersion(v, join(dir, "other/wt.json"));
    expect(readSeedSource(dir, "other/wt.json")).toEqual({ from: "other/wt.json, version 3 of bundle wt", files: v1Files });
    expect(readSeedSource(join(dir, "scripts"), "other/wt.json").files).toEqual(v1Files);
    expect(readSeedSource(dir, join(dir, "other/wt.json")).files).toEqual(v1Files);
  });

  it("fails when BUNDLE_SEED_FILE names a file that does not exist", () => {
    expect(() => readSeedSource(checkout, ".bundles/no-such-export.json")).toThrow(`${join(checkout, ".bundles/no-such-export.json")} does not exist`);
  });

  it("refuses a file that is not JSON or not a bundle version", () => {
    const dir = repo();
    mkdirSync(join(dir, ".bundles"));
    writeFileSync(join(dir, SEED_FILE), "{");
    expect(() => readSeedFile(join(dir, SEED_FILE), dir)).toThrow(/^\.bundles\/wt\.json is not JSON: /);
    writeFileSync(join(dir, SEED_FILE), JSON.stringify({ files: [] }));
    expect(() => readSeedFile(join(dir, SEED_FILE), dir)).toThrow(/^\.bundles\/wt\.json is not a bundle version: /);
  });

  it("a seed with bundle wt in the store reads no file", async () => {
    const { client, app } = await setup();
    const writer = writerOf(app);
    await writer.create({ name: "wt" });
    await writer.write("wt", { base: null, note: "", files: v1Files });
    const read = () => {
      throw new Error("the seed read the file");
    };
    expect(await seedBundle({ client, writer, read })).toBe("exists");
    expect(await client.bundles.versions("wt")).toHaveLength(1);
  });
});
