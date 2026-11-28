import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import {
  ApiRequestError,
  type BundleFile,
  BundleVersion,
  type BundleWriter,
  type Client,
  createBundleWriter,
  createClient,
  HANDOFF_DIR,
  type Team,
} from "@watchtower/contract";

// The bundle:seed command (ADR 0034, Seed): writes the instruction files as the first version of the bundle of WT,
// through the api with WATCHTOWER_TOKEN. The files are from the export file of make bundle-export when it exists,
// else from the pinned commit of git history. With --handoff (bundle:handoff), it adds the default handoff files of the
// runner to the current version instead (addHandoffFiles). This file is the only caller of createBundleWriter.

export const SEED_BUNDLE = "wt";
export const SEED_TEAM: Team = "WT";
// The last commit of main with the instruction files in git (WT-793). After it, the files are only in the store.
export const SEED_COMMIT = "90d09f1b0457d238217c08d3438bd2af141fdeb7";
// The export file of make bundle-export, from the top of the checkout. BUNDLE_SEED_FILE sets another path.
export const SEED_FILE = ".bundles/wt.json";
// The skills, the bindings, the scripts that the skills run, and the files that the scripts read.
export const SEED_PATHS = ["docs/skills", "docs/agents", "scripts/prose-lint", "scripts/prose-lint.d", "scripts/open-threads"];
// The files under SEED_PATHS at the pinned commit that are not instructions: git has them at another path.
export const SEED_EXCLUDED = ["docs/agents/host-services.md"];

const git = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, maxBuffer: 64 * 1024 * 1024 });

// The files of a seed, and where they are from: the commit or the export file. The note of the version names it.
export type SeedSource = { from: string; files: BundleFile[] };

// The top of the git checkout at cwd.
export const checkoutTop = (cwd: string) => git(cwd, ["rev-parse", "--show-toplevel"]).toString().trim();

// The files under the paths at the ref of the git checkout at cwd, with the git file mode: 100755 is executable. The
// files of SEED_EXCLUDED are not in it.
// An error when the checkout does not have the ref, for a file with another mode, for example a symlink, and for a
// file that is not UTF-8 text. The paths are from the top of the checkout, also when cwd is a directory in it.
export function readSeedFiles(cwd: string, ref = SEED_COMMIT, paths = SEED_PATHS): SeedSource {
  const top = checkoutTop(cwd);
  let sha: string;
  try {
    sha = git(top, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).toString().trim();
  } catch {
    throw new Error(`the checkout at ${top} has no ${ref}: run git fetch --unshallow origin in a shallow clone, else git fetch origin, then run the seed again`);
  }
  const entries = git(top, ["ls-tree", "-r", "-z", sha, "--", ...paths])
    .toString()
    .split("\0")
    .filter((entry) => entry && !SEED_EXCLUDED.includes(entry.slice(entry.indexOf("\t") + 1)));
  if (entries.length === 0) throw new Error(`${ref} has no file in ${paths.join(", ")}`);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const files = entries.map((entry) => {
    const [info, path] = entry.split("\t") as [string, string];
    const [mode] = info.split(" ");
    if (mode !== "100644" && mode !== "100755") throw new Error(`${path} at ${ref} has the mode ${mode}: a bundle takes only files`);
    const content = git(top, ["show", `${sha}:${path}`]);
    try {
      return { path, content: decoder.decode(content), executable: mode === "100755" };
    } catch {
      throw new Error(`${path} at ${ref} is not UTF-8 text`);
    }
  });
  return { from: ref === sha ? `commit ${sha}` : `${ref} ${sha}`, files };
}

// The files of the export file of make bundle-export: the JSON of a BundleVersion. An error for a file that is not
// JSON or not a BundleVersion.
export function readSeedFile(file: string, cwd = process.cwd()): SeedSource {
  const name = relative(cwd, file) || file;
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`${name} is not JSON: ${(err as Error).message}`);
  }
  const parsed = BundleVersion.safeParse(json);
  if (!parsed.success) throw new Error(`${name} is not a bundle version: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  const version = parsed.data;
  return { from: `${name}, version ${version.number} of bundle ${version.bundle}`, files: version.files };
}

// The path of the export file: BUNDLE_SEED_FILE, from the top of the checkout when it is relative. SEED_FILE when
// BUNDLE_SEED_FILE is not set or is empty.
export const seedFilePath = (top: string, env: string | undefined) => {
  const file = env || SEED_FILE;
  return isAbsolute(file) ? file : join(top, file);
};

// The source of the seed. With no BUNDLE_SEED_FILE (file is undefined or empty): SEED_FILE when it exists, else the
// pinned commit. With BUNDLE_SEED_FILE: that file, and an error when it does not exist. root is in the checkout.
export function readSeedSource(root: string, file: string | undefined): SeedSource {
  const top = checkoutTop(root);
  const path = seedFilePath(top, file);
  if (existsSync(path)) return readSeedFile(path, top);
  if (file) throw new Error(`${path} does not exist`);
  return readSeedFiles(top);
}

export type SeedResult = "seeded" | "exists";

// Writes version 1 of the bundle from the source. It reads the source only for the write. With a version of the
// bundle in the store, it writes no version. A bundle with no version, for example after a seed that stopped after
// the create, gets its version 1. When no bundle has the team, for example after a seed that stopped after the
// write, the team gets the bundle. A team with a bundle keeps it, also when it is another bundle.
export async function seedBundle({
  client,
  writer,
  read,
  bundle = SEED_BUNDLE,
  team = SEED_TEAM,
}: {
  client: Pick<Client, "bundles">;
  writer: BundleWriter;
  read: () => SeedSource;
  bundle?: string;
  team?: Team;
}): Promise<SeedResult> {
  // Sets the bundle of the team only when no bundle has the team.
  const claimTeam = async () => {
    const teamHasBundle = (await client.bundles.list()).some((b) => b.teams.includes(team));
    if (!teamHasBundle) await writer.setTeam(team, { bundle });
  };
  const exists = async (): Promise<SeedResult> => {
    await claimTeam();
    return "exists";
  };
  let found = (await client.bundles.list()).find((b) => b.name === bundle);
  if (found?.current) return exists();
  if (!found) {
    try {
      found = await writer.create({ name: bundle });
    } catch (err) {
      // Another seed created it after the list.
      if (!(err instanceof ApiRequestError && err.status === 409)) throw err;
    }
  }
  const source = read();
  try {
    await writer.write(bundle, { base: null, note: `Seed from ${source.from}`, files: source.files });
  } catch (err) {
    // Another seed wrote version 1 after the list.
    if (err instanceof ApiRequestError && err.status === 409) return exists();
    throw err;
  }
  await claimTeam();
  return "seeded";
}

// The default handoff files of the runner (ADR 0031): the blocks and the shape table, from the top of the checkout.
export const HANDOFF_SOURCE = "packages/runner/src/handoff";

// The default handoff files of the checkout at top, at their paths in a bundle.
export function readHandoffFiles(top: string): BundleFile[] {
  const dir = join(top, HANDOFF_SOURCE);
  return readdirSync(dir)
    .filter((name) => name.endsWith(".md") || name === "shapes.json")
    .sort()
    .map((name) => ({ path: `${HANDOFF_DIR}${name}`, content: readFileSync(join(dir, name), "utf8"), executable: false }));
}

export type HandoffResult = { added: number } | "exists";

// bundle:handoff (WT-949): writes the files of the current version of the bundle with the default handoff files as a
// new version, on the base of the current version. A version that has handoff files gets no new version: a person
// edits them in the web app (/bundles/wt). A bundle with no version throws, and so does a 409 of the write (another
// write came first): the next run of the command reads the new current version.
export async function addHandoffFiles({
  client,
  writer,
  read,
  bundle = SEED_BUNDLE,
}: {
  client: Pick<Client, "bundles">;
  writer: Pick<BundleWriter, "write">;
  read: () => BundleFile[];
  bundle?: string;
}): Promise<HandoffResult> {
  const found = (await client.bundles.list()).find((b) => b.name === bundle);
  if (!found?.current) throw new Error(`bundle ${bundle} has no version: run make up, which seeds it`);
  const current = await client.bundles.version(bundle, found.current.number);
  if (current.files.some((f) => f.path.startsWith(HANDOFF_DIR))) return "exists";
  const handoff = read();
  await writer.write(bundle, { base: current.number, note: "Add the handoff blocks and the shape table (WT-949)", files: [...current.files, ...handoff] });
  return { added: handoff.length };
}

// Waits for GET /health of the api: `make up` starts the api in the background. The api applies the migrations
// before it listens (server.ts), so after GET /health answers, the bundle routes have their tables.
export async function waitForApi(client: Pick<Client, "health">, timeoutMs: number, intervalMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await client.health({ timeoutMs: intervalMs * 5 });
      return;
    } catch (err) {
      if (Date.now() >= deadline) throw new Error(`the api did not answer GET /health in ${timeoutMs / 1000} s: ${(err as Error).message}`);
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }
}

async function main(): Promise<void> {
  const options = { baseUrl: process.env.WATCHTOWER_API_URL || "http://localhost:8100", token: process.env.WATCHTOWER_TOKEN || undefined };
  const client = createClient(options);
  // make gives BUNDLE_ROOT. pnpm runs the command in packages/api.
  const root = process.env.BUNDLE_ROOT || process.cwd();
  await waitForApi(client, Number(process.env.WATCHTOWER_SEED_WAIT_S || 120) * 1000);
  if (process.argv.includes("--handoff")) {
    const added = await addHandoffFiles({ client, writer: createBundleWriter(options), read: () => readHandoffFiles(checkoutTop(root)) });
    console.log(added === "exists" ? `bundle: ${SEED_BUNDLE} has handoff files, no new version` : `bundle: ${SEED_BUNDLE}: a new version with ${added.added} handoff files`);
    return;
  }
  let source: SeedSource | undefined;
  const read = () => (source = readSeedSource(root, process.env.BUNDLE_SEED_FILE));
  const result = await seedBundle({ client, writer: createBundleWriter(options), read });
  console.log(
    result === "seeded" && source
      ? `bundle: ${SEED_BUNDLE} version 1 from ${source.from}`
      : `bundle: ${SEED_BUNDLE} is in the store, no seed`,
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((err: unknown) => {
    const issues = err instanceof ApiRequestError ? (err.body?.issues ?? []).map((i) => `\n  ${i.path}: ${i.message}`).join("") : "";
    console.error(`bundle:seed: ${err instanceof Error ? err.message : String(err)}${issues}`);
    process.exit(1);
  });
}
