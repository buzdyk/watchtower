import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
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
  type Team,
} from "@watchtower/contract";
import { readStarterBundle, STARTER_DIR } from "./starter-bundle.ts";

// The bundle:seed command (ADR 0034, Seed): writes the instruction files as the first version of the bundle of WT,
// through the api with WATCHTOWER_TOKEN. The files are from the export file of make bundle-export. With no export
// file, they are the starter bundle of the checkout (starter-bundle.ts). It reads no git commit. After the seed, a
// person edits the bundle in /bundles/wt: a change to the starter bundle reaches only a store with no version.

export const SEED_BUNDLE = "wt";
export const SEED_TEAM: Team = "WT";
// The export file of make bundle-export, from the top of the checkout. BUNDLE_SEED_FILE sets another path.
export const SEED_FILE = ".bundles/wt.json";

const git = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, maxBuffer: 64 * 1024 * 1024 });

// The files of a seed, and where they are from: the export file or the starter bundle. The note of the version and
// the printed line name it.
export type SeedSource = { from: string; files: BundleFile[] };

// The top of the git checkout at cwd.
export const checkoutTop = (cwd: string) => git(cwd, ["rev-parse", "--show-toplevel"]).toString().trim();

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

// The name of the starter bundle in the note of the version and in the printed line.
export const STARTER_FROM = `the starter bundle (${STARTER_DIR}/)`;

// The source of the seed. With no BUNDLE_SEED_FILE (file is undefined or empty): SEED_FILE when it exists, else the
// starter bundle, and an error that names its path when the checkout has no starter bundle. With BUNDLE_SEED_FILE:
// that file, and an error when it does not exist. top is the top of the checkout. It runs no git.
export function readSeedSource(top: string, file: string | undefined): SeedSource {
  const path = seedFilePath(top, file);
  if (existsSync(path)) return readSeedFile(path, top);
  if (file) throw new Error(`${path} does not exist`);
  return { from: STARTER_FROM, files: readStarterBundle(top) };
}

// seeded: version 1 from the source. exists: the bundle has a version.
export type SeedResult = "seeded" | "exists";

// The line that bundle:seed prints for the result. source is the source of a seeded result.
export function seedLine(result: SeedResult, source: SeedSource | null): string {
  if (result === "seeded" && source) return `bundle: ${SEED_BUNDLE} version 1 from ${source.from}`;
  return `bundle: ${SEED_BUNDLE} is in the store, no seed`;
}

// Writes version 1 of the bundle from the source. It reads the source only for the write. With a version of the
// bundle in the store, it writes no version. A bundle with no version, for example after a seed that stopped after
// the create, gets its version 1. It reads the source before the create: when the read fails, the seed fails and
// creates no bundle. When no bundle has the team, for example after a seed that stopped after the write, the team
// gets the bundle. A team with a bundle keeps it, also when it is another bundle.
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
  const source = read();
  if (!found) {
    try {
      found = await writer.create({ name: bundle });
    } catch (err) {
      // Another seed created it after the list.
      if (!(err instanceof ApiRequestError && err.status === 409)) throw err;
    }
  }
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
  // make gives BUNDLE_ROOT, the top of the checkout. Without it, the top of the git checkout of the command.
  const top = process.env.BUNDLE_ROOT || checkoutTop(process.cwd());
  await waitForApi(client, Number(process.env.WATCHTOWER_SEED_WAIT_S || 120) * 1000);
  let source = null as SeedSource | null;
  const read = () => (source = readSeedSource(top, process.env.BUNDLE_SEED_FILE));
  const result = await seedBundle({ client, writer: createBundleWriter(options), read });
  console.log(seedLine(result, source));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((err: unknown) => {
    const issues = err instanceof ApiRequestError ? (err.body?.issues ?? []).map((i) => `\n  ${i.path}: ${i.message}`).join("") : "";
    console.error(`bundle:seed: ${err instanceof Error ? err.message : String(err)}${issues}`);
    process.exit(1);
  });
}
