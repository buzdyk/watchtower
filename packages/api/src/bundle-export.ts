import { execFileSync } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { ApiRequestError, ApiTimeoutError, BUNDLE_LOADED_DIRS, type BundleVersion, type Client, createClient } from "@watchtower/contract";
import { checkoutTop, SEED_TEAM, seedFilePath } from "./bundle-seed.ts";

// The bundle:export command (ADR 0034, Git): make skills writes the current version of the bundle of WT into the
// checkout of a person, and make bundle-export writes it to the export file that bundle:seed reads.

// The files and the links of the last make skills, from the top of the checkout. The next make skills removes each
// one that the new version does not have.
export const SKILLS_MANIFEST = ".bundles/skills.json";
const SKILLS_DIR = "docs/skills/";
const LINKS_DIR = ".claude/skills/";

type Manifest = { files: string[]; links: string[] };

export type SkillsResult = {
  // The paths of the files and the links that make skills wrote.
  files: string[];
  links: string[];
  // The paths that git tracks: make skills does not write them, for example scripts/prose-lint.
  skipped: string[];
  // The paths of the version that are not in BUNDLE_LOADED_DIRS, for example .env: make skills does not write them.
  outside: string[];
  // The files and the links of the last make skills that the version does not have.
  removed: string[];
  // The written paths that git does not ignore: git status shows them.
  notIgnored: string[];
  // The problems that do not stop make skills, for example a manifest that is not JSON.
  warnings: string[];
};

const git = (root: string, args: string[], input?: string) =>
  execFileSync("git", args, { cwd: root, input, maxBuffer: 64 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"] }).toString();

// The current version of the bundle of the team. An error with the reason when the api does not answer, or the team
// has no version.
export async function fetchBundle(client: Pick<Client, "teams">, baseUrl: string, team = SEED_TEAM): Promise<BundleVersion> {
  try {
    return await client.teams.bundle(team);
  } catch (err) {
    if (err instanceof ApiRequestError && err.status === 404) throw new Error(`team ${team} has no bundle, or its bundle has no version: make up seeds it`);
    if (err instanceof ApiRequestError) throw new Error(`GET /teams/${team}/bundle of the api at ${baseUrl} gave ${err.status}: ${err.message}`);
    if (err instanceof ApiTimeoutError) throw new Error(`the api at ${baseUrl} did not answer in ${err.timeoutMs / 1000} s`);
    throw new Error(`the api at ${baseUrl} did not answer: ${(err as Error).message}. Start the stack with make up`);
  }
}

// Writes the version to the export file as JSON, through a temp file, so that a stop leaves the old file.
export function exportVersion(version: BundleVersion, file: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(version, null, 2)}\n`);
  renameSync(tmp, file);
}

// The manifest of the last make skills, and a warning when the file is there but is not a manifest: then the files of
// the last make skills that the new version does not have stay.
const readManifest = (root: string): { manifest: Manifest; warning?: string } => {
  let text: string;
  try {
    text = readFileSync(join(root, SKILLS_MANIFEST), "utf8");
  } catch {
    return { manifest: { files: [], links: [] } };
  }
  try {
    const json = JSON.parse(text) as Partial<Manifest>;
    const strings = (v: unknown) => (Array.isArray(v) ? v.filter((p): p is string => typeof p === "string") : []);
    return { manifest: { files: strings(json.files), links: strings(json.links) } };
  } catch (err) {
    return {
      manifest: { files: [], links: [] },
      warning: `${SKILLS_MANIFEST} is not JSON (${(err as Error).message}): the files of the last make skills that the version does not have stay`,
    };
  }
};

// Writes the content to the path through a temp file, so that a stop leaves the old file. The rename replaces a link
// at the path, and does not write through it. A failed write or rename removes the temp file.
const writeThroughTmp = (full: string, content: string, fileMode: number) => {
  const tmp = `${full}.tmp-skills`;
  try {
    // A temp file of a stopped run, or a link at the temp path, goes first: writeFileSync writes through a link.
    rmSync(tmp, { force: true });
    writeFileSync(tmp, content);
    chmodSync(tmp, fileMode);
    renameSync(tmp, full);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
};

const lstat = (path: string) => {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
};

// Removes the empty directories from the directory of the path up to the root. The root stays.
const removeEmptyDirs = (root: string, path: string) => {
  for (let dir = dirname(path); dir !== "." && dir !== ""; dir = dirname(dir)) {
    const full = join(root, dir);
    if (!lstat(full)?.isDirectory() || readdirSync(full).length > 0) return;
    rmdirSync(full);
  }
};

const inLoadedDirs = (path: string) => BUNDLE_LOADED_DIRS.some((dir) => path.startsWith(dir));

// The name of each skill of the version: a directory of docs/skills/ with a SKILL.md.
const skillNames = (paths: string[]) =>
  paths.filter((p) => p.startsWith(SKILLS_DIR) && p.slice(SKILLS_DIR.length).split("/").length === 2 && p.endsWith("/SKILL.md")).map((p) => p.split("/")[2]!);

// True when each entry under the directory, at any depth, is a directory or one of the paths. rel is from the root.
const holdsOnly = (root: string, rel: string, paths: Set<string>): boolean =>
  readdirSync(join(root, rel), { withFileTypes: true }).every((entry) => {
    const path = `${rel}/${entry.name}`;
    return entry.isDirectory() ? holdsOnly(root, path, paths) : paths.has(path);
  });

// Writes each file of the version at its path in the checkout at root, with mode 0755 when it is executable, and
// links .claude/skills/<name> to ../../docs/skills/<name> for each skill. It writes only the paths in
// BUNDLE_LOADED_DIRS, as the runner, and does not write a path that git tracks. It removes each file and link of the
// last make skills that the version does not have, in the same directories, and touches no other file.
// The removal is before the writes, so that a file of the last version can become a directory, and the reverse.
export function writeSkills(root: string, version: BundleVersion): SkillsResult {
  const tracked = new Set(git(root, ["ls-files", "-z"]).split("\0").filter(Boolean));
  const skipped: string[] = [];
  const outside: string[] = [];
  const files = version.files
    .filter((f) => inLoadedDirs(f.path) || !outside.push(f.path))
    .filter((f) => !(tracked.has(f.path) && skipped.push(f.path)));
  const links = skillNames(files.map((f) => f.path))
    .map((name) => `${LINKS_DIR}${name}`)
    .filter((link) => !(tracked.has(link) && skipped.push(link)));
  const { manifest: old, warning } = readManifest(root);
  const keep = new Set([...files.map((f) => f.path), ...links]);
  // A path of an old manifest outside these directories stays, for example .env of a manifest before this check.
  const oldPaths = [...old.files.filter(inLoadedDirs), ...old.links.filter((link) => link.startsWith(LINKS_DIR))];
  const drop = new Set(oldPaths.filter((path) => !keep.has(path) && !tracked.has(path)));

  // Checked before each removal and each write, so that the error leaves the checkout as it is.
  for (const link of links) {
    const stat = lstat(join(root, link));
    if (stat && !stat.isSymbolicLink()) throw new Error(`${link} is not a link: remove it, then run make skills again`);
  }
  for (const path of keep) {
    // A directory at the path goes only when the removal empties it.
    if (lstat(join(root, path))?.isDirectory() && !holdsOnly(root, path, drop)) {
      throw new Error(`${path} is a directory, and version ${version.number} has a file there: remove it, then run make skills again`);
    }
    // A parent that is not a directory, for example a file or a link, goes only when the removal removes it.
    for (let dir = dirname(path); dir !== "." && dir !== ""; dir = dirname(dir)) {
      const stat = lstat(join(root, dir));
      if (stat && !stat.isDirectory() && !drop.has(dir)) {
        throw new Error(`${dir} is not a directory, and version ${version.number} has ${path} in it: remove it, then run make skills again`);
      }
    }
  }

  const removed: string[] = [];
  for (const path of drop) {
    const stat = lstat(join(root, path));
    if (stat && (stat.isFile() || stat.isSymbolicLink())) {
      rmSync(join(root, path));
      removed.push(path);
    }
    removeEmptyDirs(root, path);
  }

  for (const file of files) {
    const full = join(root, file.path);
    mkdirSync(dirname(full), { recursive: true });
    // A directory that the checks allow holds only empty directories after the removal.
    if (lstat(full)?.isDirectory()) rmSync(full, { recursive: true });
    writeThroughTmp(full, file.content, file.executable ? 0o755 : 0o644);
  }
  for (const link of links) {
    const full = join(root, link);
    const target = `../../${SKILLS_DIR}${link.slice(LINKS_DIR.length)}`;
    mkdirSync(dirname(full), { recursive: true });
    if (lstat(full)) rmSync(full);
    symlinkSync(target, full);
  }

  const manifest: Manifest = { files: files.map((f) => f.path), links };
  mkdirSync(dirname(join(root, SKILLS_MANIFEST)), { recursive: true });
  writeThroughTmp(join(root, SKILLS_MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`, 0o644);

  // git check-ignore exits 1 when it ignores none of the paths.
  const written = [...files.map((f) => f.path), ...links];
  let ignored = new Set<string>();
  try {
    ignored = new Set(git(root, ["check-ignore", "--no-index", "-z", "--stdin"], written.join("\0")).split("\0"));
  } catch {}
  const notIgnored = written.filter((p) => !ignored.has(p));
  return { files: manifest.files, links, skipped, outside, removed, notIgnored, warnings: warning ? [warning] : [] };
}

// The lines that make skills prints.
export function skillsReport(version: BundleVersion, result: SkillsResult): string[] {
  return [
    `skills: version ${version.number} of bundle ${version.bundle}: ${result.files.length} files and ${result.links.length} links`,
    ...result.outside.map((p) => `skills: skipped ${p}, which is not in ${BUNDLE_LOADED_DIRS.join(", ")}`),
    ...result.skipped.map((p) => `skills: skipped ${p}, which git tracks`),
    ...result.removed.map((p) => `skills: removed ${p}, which version ${version.number} does not have`),
    ...result.notIgnored.map((p) => `skills: warning, git does not ignore ${p}`),
    ...result.warnings.map((w) => `skills: warning, ${w}`),
  ];
}

async function main(command: string | undefined): Promise<void> {
  if (command !== "skills" && command !== "export") throw new Error("usage: bundle:export skills|export");
  const baseUrl = process.env.WATCHTOWER_API_URL || "http://localhost:8100";
  const client = createClient({ baseUrl, token: process.env.WATCHTOWER_TOKEN || undefined });
  const root = process.env.BUNDLE_ROOT || checkoutTop(process.cwd());
  const version = await fetchBundle(client, baseUrl);
  if (command === "skills") {
    for (const line of skillsReport(version, writeSkills(root, version))) console.log(line);
    return;
  }
  const file = seedFilePath(root, process.env.BUNDLE_SEED_FILE);
  exportVersion(version, file);
  console.log(`bundle-export: version ${version.number} of bundle ${version.bundle} to ${relative(root, file) || file}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const command = process.argv[2];
  main(command).catch((err: unknown) => {
    console.error(`${command === "export" ? "bundle-export" : "skills"}: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
