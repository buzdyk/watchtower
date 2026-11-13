import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { ApiRequestError, type BundleFile, type BundleWriter, type Client, createBundleWriter, createClient, type Team } from "@watchtower/contract";

// The bundle:seed command (ADR 0034, Seed): the first version of the bundle of WT is a copy of the instruction files
// of origin/main. `make up` runs it after the start of the api, so each new stack has a bundle. It writes through the
// api with WATCHTOWER_TOKEN, as a person does in the web app.

export const SEED_BUNDLE = "wt";
export const SEED_TEAM: Team = "WT";
export const SEED_REF = "origin/main";
// The skills, the bindings, the scripts that the skills run, and the files that the scripts read.
export const SEED_PATHS = ["docs/skills", "docs/agents", "scripts/prose-lint", "scripts/prose-lint.d", "scripts/open-threads"];

const git = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, maxBuffer: 64 * 1024 * 1024 });

// The files of a seed, and the commit that they are from.
export type SeedSource = { ref: string; sha: string; files: BundleFile[] };

// The files under the paths at the ref of the git checkout at cwd, with the git file mode: 100755 is executable.
// An error when the checkout does not have the ref, for a file with another mode, for example a symlink, and for a
// file that is not UTF-8 text. The paths are from the top of the checkout, also when cwd is a directory in it.
export function readSeedFiles(cwd: string, ref = SEED_REF, paths = SEED_PATHS): SeedSource {
  const top = git(cwd, ["rev-parse", "--show-toplevel"]).toString().trim();
  let sha: string;
  try {
    sha = git(top, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).toString().trim();
  } catch {
    throw new Error(`the checkout at ${top} has no ${ref}: run git fetch origin, then run the seed again`);
  }
  const entries = git(top, ["ls-tree", "-r", "-z", sha, "--", ...paths])
    .toString()
    .split("\0")
    .filter(Boolean);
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
  return { ref, sha, files };
}

export type SeedResult = "seeded" | "exists";

// Writes version 1 of the bundle from the source and sets it as the bundle of the team. It reads the source only
// for the write. With a version of the bundle in the store, it writes no version. A bundle with no version, for
// example after a seed that stopped after the create, gets its version 1. When no bundle has the team, for example
// after a seed that stopped after the write, the team gets the bundle. A team with a bundle keeps it, also when it
// is another bundle.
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
    await writer.write(bundle, { base: null, note: `Seed from ${source.ref} ${source.sha}`, files: source.files });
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
  const cwd = process.cwd();
  await waitForApi(client, Number(process.env.WATCHTOWER_SEED_WAIT_S || 120) * 1000);
  let source: SeedSource | undefined;
  const result = await seedBundle({ client, writer: createBundleWriter(options), read: () => (source = readSeedFiles(cwd)) });
  console.log(
    result === "seeded" && source
      ? `bundle: ${SEED_BUNDLE} version 1 from ${SEED_REF} ${source.sha.slice(0, 12)}, the bundle of ${SEED_TEAM}`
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
