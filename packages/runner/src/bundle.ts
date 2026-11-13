import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { BUNDLE_LOADED_DIRS, type Client, type Team } from "@watchtower/contract";
import { message } from "./errors.ts";

// The instructions of the runs come from the store (ADR 0034). Each turn writes the current version of the bundle of
// the team of the runner to its own plugin directory, and loads it through the plugins option of the Agent SDK.

// The name of the plugin. Claude Code puts the skills of a plugin in its namespace: /wt:<skill>.
export const PLUGIN = "wt";
// The directory of the skills in a bundle, and the manifest of the plugin that the runner writes over each version.
const SKILLS_DIR = "docs/skills/";
// The directories of the files of a version that a turn writes. Claude Code loads other paths of a plugin as parts
// of it, for example hooks/hooks.json (hooks run commands, also in a chat), .mcp.json, agents/ and commands/. The
// turn skips each other file.
const LOADED_DIRS: readonly string[] = BUNDLE_LOADED_DIRS;
const MANIFEST = ".claude-plugin/plugin.json";
const MANIFEST_JSON = `${JSON.stringify({ name: PLUGIN, skills: `./${SKILLS_DIR}` })}\n`;

// The bundle root of the runner of a checkout: a directory under the OS temp directory, outside each checkout and
// worktree. A runner of another checkout on the host, for example of a worktree, has its own root, so that its clear
// does not remove the directories of the turns of this runner. Two runners of one checkout share the root: only the
// runner that holds the lease clears it (createBundles).
export function bundleRootFor(checkout: string): string {
  const key = createHash("sha256").update(checkout).digest("hex").slice(0, 12);
  return join(tmpdir(), "watchtower-bundles", key);
}

// The plugin name of a skill of the bundle.
export function pluginSkill(name: string): string {
  return `${PLUGIN}:${name}`;
}

// The bundle of a turn, written to its plugin directory.
export type TurnBundle = {
  versionId: string;
  // The number of the version in its bundle.
  number: number;
  dir: string;
  // The name of each skill of the version (skillsOf).
  skills: string[];
  // Removes the directory. It logs its errors.
  remove: () => Promise<void>;
};

// The file system of the bundle root.
export type BundleFs = {
  // Writes the file with the mode, and makes its directories.
  write: (path: string, content: string, mode: number) => Promise<void>;
  // Removes the file or the directory with all that is in it. No error when it does not exist.
  remove: (path: string) => Promise<void>;
  // The names of the entries of the directory. None when it does not exist.
  list: (dir: string) => Promise<string[]>;
};

export const nodeBundleFs: BundleFs = {
  async write(path, content, mode) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content, { mode });
    // writeFile applies the umask to a new file.
    await chmod(path, mode);
  },
  remove: (path) => rm(path, { recursive: true, force: true }),
  list: (dir) => readdir(dir).catch(() => []),
};

// The error of a turn whose bundle the runner could not read or write, or whose version has no skill of the run. The
// agent does not start.
export class NoBundleError extends Error {}

export function createBundles({
  client,
  team,
  root,
  fs = nodeBundleFs,
  log,
}: {
  client: Client;
  team: Team;
  root: string;
  fs?: BundleFs;
  log: (message: string) => void;
}) {
  // Removes each directory left in the bundle root, for example after a crash of the runner. Only a runner that holds
  // the lease clears: a waiting runner shares the root with the holder. It runs once, and each load waits for it.
  let clearing: Promise<void> | undefined;
  const clear = (): Promise<void> => (clearing ??= clearRoot());

  // Reads the current version of the bundle of the team and writes it to a new directory for the turn. Throws
  // NoBundleError on a 404, an error or no answer of the api, and on a failed write.
  async function load(runId: string): Promise<TurnBundle> {
    const reason = (err: unknown) => message(err).replace(/\.+$/, "");
    let version: Awaited<ReturnType<Client["teams"]["bundle"]>>;
    try {
      version = await client.teams.bundle(team);
    } catch (err) {
      throw new NoBundleError(`No instruction bundle for team ${team}: ${reason(err)}.`);
    }
    await clear();
    const dir = join(root, `${runId}-${randomUUID()}`);
    const remove = async () => {
      await fs.remove(dir).catch((err) => log(`bundle: remove ${dir}: ${message(err)}`));
    };
    try {
      for (const file of version.files) {
        if (!LOADED_DIRS.some((d) => file.path.startsWith(d))) {
          // The manifest of the runner goes at its path below.
          if (file.path !== MANIFEST) log(`bundle: version ${version.number} of team ${team}: skipped ${file.path}, which is not in ${LOADED_DIRS.join(", ")}`);
          continue;
        }
        const path = join(dir, file.path);
        // The contract refuses a path with a ".." segment. This is a second check.
        if (relative(dir, path).split(sep)[0] === "..") throw new Error(`the path ${file.path} leaves the plugin directory`);
        await fs.write(path, file.content, file.executable ? 0o755 : 0o644);
      }
      // The manifest of the runner, also over a file of the bundle at its path.
      await fs.write(join(dir, MANIFEST), MANIFEST_JSON, 0o644);
    } catch (err) {
      await remove();
      // The bundle exists: the write failed.
      throw new NoBundleError(`The runner could not write the instruction bundle of team ${team}: ${reason(err)}.`);
    }
    return { versionId: version.id, number: version.number, dir, skills: skillsOf(version.files), remove };
  }

  async function clearRoot(): Promise<void> {
    const entries = await fs.list(root).catch((err) => {
      log(`bundle: list ${root}: ${message(err)}`);
      return [];
    });
    await Promise.all(entries.map((entry) => fs.remove(join(root, entry)).catch((err) => log(`bundle: remove ${entry}: ${message(err)}`))));
  }

  // The skills and the commands of the target repo in the checkout cwd: the session turns each of them off (ADR 0034).
  const repoSkills = (cwd: string) => repoSkillsOf(cwd, fs);

  return { load, clear, repoSkills, team, root };
}

export type Bundles = ReturnType<typeof createBundles>;

// The name of each skill of the files: a directory of docs/skills/ with a SKILL.md, in order. Claude Code 2.1.308 names
// a skill of the skills directory of a plugin by its directory, with "-" for each character that is not a letter, a
// digit, "_" or "-". It does not use the name of the frontmatter. So the Agent SDK refuses no name of the list.
export function skillsOf(files: { path: string }[]): string[] {
  const names = new Set<string>();
  for (const { path } of files) {
    const match = /^docs\/skills\/([^/]+)\/SKILL\.md$/.exec(path);
    if (match) names.add(match[1]!.replace(/[^a-zA-Z0-9_-]/g, "-"));
  }
  return [...names].sort();
}

// The names of the skills and the commands that Claude Code loads from the checkout at the start of a session:
// .claude/skills/<name>/ and .claude/commands/<path>.md, with ":" between the directories of the path. A prompt
// /<name> runs such a skill with no Skill call, so the skill gate does not see it. The session turns each name off
// with skillOverrides. A name off does not turn off wt:<name>.
export async function repoSkillsOf(cwd: string, fs: Pick<BundleFs, "list">): Promise<string[]> {
  const names = new Set(await fs.list(join(cwd, ".claude", "skills")));
  const commands = async (dir: string, prefix: string[]): Promise<void> => {
    for (const entry of await fs.list(dir)) {
      if (entry.endsWith(".md")) names.add([...prefix, entry.slice(0, -3)].join(":"));
      else await commands(join(dir, entry), [...prefix, entry]);
    }
  };
  await commands(join(cwd, ".claude", "commands"), []);
  return [...names].sort();
}
