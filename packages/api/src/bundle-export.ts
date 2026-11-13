import { execFileSync } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { ApiRequestError, ApiTimeoutError, type BundleVersion, type Client, createClient } from "@watchtower/contract";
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
  // The files and the links of the last make skills that the version does not have.
  removed: string[];
  // The written paths that git does not ignore: git status shows them.
  notIgnored: string[];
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

const readManifest = (root: string): Manifest => {
  try {
    const json = JSON.parse(readFileSync(join(root, SKILLS_MANIFEST), "utf8")) as Partial<Manifest>;
    const strings = (v: unknown) => (Array.isArray(v) ? v.filter((p): p is string => typeof p === "string") : []);
    return { files: strings(json.files), links: strings(json.links) };
  } catch {
    return { files: [], links: [] };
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

// The name of each skill of the version: a directory of docs/skills/ with a SKILL.md.
const skillNames = (paths: string[]) =>
  paths.filter((p) => p.startsWith(SKILLS_DIR) && p.slice(SKILLS_DIR.length).split("/").length === 2 && p.endsWith("/SKILL.md")).map((p) => p.split("/")[2]!);

// Writes each file of the version at its path in the checkout at root, with mode 0755 when it is executable, and
// links .claude/skills/<name> to ../../docs/skills/<name> for each skill. It does not write a path that git tracks.
// It removes each file and link of the last make skills that the version does not have, and touches no other file.
export function writeSkills(root: string, version: BundleVersion): SkillsResult {
  const tracked = new Set(git(root, ["ls-files", "-z"]).split("\0").filter(Boolean));
  const skipped: string[] = [];
  const files = version.files.filter((f) => !(tracked.has(f.path) && skipped.push(f.path)));
  const links = skillNames(files.map((f) => f.path))
    .map((name) => `${LINKS_DIR}${name}`)
    .filter((link) => !(tracked.has(link) && skipped.push(link)));
  const old = readManifest(root);
  // Checked before each write, so that the error leaves the checkout as it is.
  for (const link of links) {
    const stat = lstat(join(root, link));
    if (stat && !stat.isSymbolicLink()) throw new Error(`${link} is not a link: remove it, then run make skills again`);
  }

  for (const file of files) {
    const full = join(root, file.path);
    mkdirSync(dirname(full), { recursive: true });
    // A link at the path is replaced, not written through.
    if (lstat(full)?.isSymbolicLink()) rmSync(full);
    const tmp = `${full}.tmp-skills`;
    writeFileSync(tmp, file.content);
    chmodSync(tmp, file.executable ? 0o755 : 0o644);
    renameSync(tmp, full);
  }
  for (const link of links) {
    const full = join(root, link);
    const target = `../../${SKILLS_DIR}${link.slice(LINKS_DIR.length)}`;
    mkdirSync(dirname(full), { recursive: true });
    if (lstat(full)) rmSync(full);
    symlinkSync(target, full);
  }

  const removed: string[] = [];
  const keep = new Set([...files.map((f) => f.path), ...links]);
  for (const path of [...old.files, ...old.links]) {
    if (keep.has(path) || tracked.has(path)) continue;
    const stat = lstat(join(root, path));
    if (stat && (stat.isFile() || stat.isSymbolicLink())) {
      rmSync(join(root, path));
      removed.push(path);
    }
    removeEmptyDirs(root, path);
  }

  const manifest: Manifest = { files: files.map((f) => f.path), links };
  mkdirSync(dirname(join(root, SKILLS_MANIFEST)), { recursive: true });
  writeFileSync(join(root, SKILLS_MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);

  // git check-ignore exits 1 when it ignores none of the paths.
  const written = [...files.map((f) => f.path), ...links];
  let ignored = new Set<string>();
  try {
    ignored = new Set(git(root, ["check-ignore", "--no-index", "-z", "--stdin"], written.join("\0")).split("\0"));
  } catch {}
  const notIgnored = written.filter((p) => !ignored.has(p));
  return { files: manifest.files, links, skipped, removed, notIgnored };
}

// The lines that make skills prints.
export function skillsReport(version: BundleVersion, result: SkillsResult): string[] {
  return [
    `skills: version ${version.number} of bundle ${version.bundle}: ${result.files.length} files and ${result.links.length} links`,
    ...result.skipped.map((p) => `skills: skipped ${p}, which git tracks`),
    ...result.removed.map((p) => `skills: removed ${p}, which version ${version.number} does not have`),
    ...result.notIgnored.map((p) => `skills: warning, git does not ignore ${p}`),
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
