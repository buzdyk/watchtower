import { execFileSync } from "node:child_process";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ApiRequestError, type BundleFile, type BundleWriter, type Client, createBundleWriter, createClient } from "@watchtower/contract";
import { checkoutTop, SEED_BUNDLE } from "./bundle-seed.ts";
import { readBundleDir, readBundleFile, STARTER_DIR } from "./starter-bundle.ts";

// The bundle:import command (ADR 0034, Edit): a person writes the files of a directory of the checkout as a new
// version of a named bundle, through the api with WATCHTOWER_TOKEN. The directory is the starter bundle unless
// BUNDLE_DIR names another one. The store stays the source of the runs: the command writes only when a person runs
// it, and no run, merge or make up runs it.

// The files of the checkout that each import adds (ADR 0034, Git: the bundle has a copy): CI and the hook run them
// from git.
export const CHECKOUT_FILE = "scripts/prose-lint";
export const CHECKOUT_DIR = "scripts/prose-lint.d";

// The files of an import, and the directory that they are from as the note and the printed line name it.
export type ImportSource = { from: string; files: BundleFile[] };

const reason = (err: unknown) => (err as NodeJS.ErrnoException).code ?? (err as Error).message;

// The files of an import: the files of the directory at their paths in a bundle, plus scripts/prose-lint and
// scripts/prose-lint.d/ of the checkout. A file of the directory wins over the file of the checkout at its path. dir
// is from the top of the checkout when it is relative, and the starter bundle when it is undefined or empty. An error
// that names the directory when it does not exist or has no file.
export function readImportSource(top: string, dir: string | undefined): ImportSource {
  const root = resolve(top, dir || STARTER_DIR);
  let files: BundleFile[];
  try {
    files = readBundleDir(root);
  } catch (err) {
    throw new Error(`${root} is not a directory (${reason(err)})`);
  }
  if (!files.length) throw new Error(`${root} has no file`);
  let copies: BundleFile[];
  try {
    copies = [
      readBundleFile(join(top, CHECKOUT_FILE), CHECKOUT_FILE),
      ...readBundleDir(join(top, CHECKOUT_DIR)).map((f) => ({ ...f, path: `${CHECKOUT_DIR}/${f.path}` })),
    ];
  } catch (err) {
    throw new Error(`the checkout at ${top} has no ${CHECKOUT_FILE} with ${CHECKOUT_DIR}/ (${reason(err)})`);
  }
  const paths = new Set(files.map((f) => f.path));
  const inside = relative(top, root);
  return {
    from: inside && !inside.startsWith("..") ? `${inside}/` : root,
    files: [...files, ...copies.filter((f) => !paths.has(f.path))].sort((a, b) => (a.path < b.path ? -1 : 1)),
  };
}

// The short hash of the commit of the checkout. An error when top is not in a git checkout.
export const checkoutCommit = (top: string) => execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: top }).toString().trim();

// True when the two sets of files have the same paths, contents and executable flags.
function sameFiles(a: BundleFile[], b: BundleFile[]): boolean {
  if (a.length !== b.length) return false;
  const byPath = new Map(a.map((f) => [f.path, f]));
  return b.every((f) => byPath.get(f.path)?.content === f.content && byPath.get(f.path)?.executable === f.executable);
}

// written: the new version with this number. equal: the files are equal to the files of the current version, which
// has this number, and the import wrote no version.
export type ImportResult = { result: "written" | "equal"; number: number };

// The note of the version of an import.
export const importNote = (source: ImportSource, commit: string) => `Import from ${source.from} at commit ${commit}`;

// The line that bundle:import prints for the result.
export function importLine(bundle: string, { result, number }: ImportResult, source: ImportSource, commit: string): string {
  if (result === "written") return `bundle: ${bundle} version ${number} from ${source.from} at commit ${commit}`;
  return `bundle: ${bundle} version ${number} has the files of ${source.from}, no new version`;
}

// Writes the source as a new version of the bundle, with base the current version. The new version has exactly the
// files of the source: a file that only the current version has is not in it. A bundle with no version gets version
// 1. With files equal to the files of the current version, it writes no version. An error that names the bundle when
// no bundle has the name: it creates no bundle. An error that says to run it again when another write came after the
// read (409). Each other error of the api goes to the caller, for example the 400 of the handoff checks (ADR 0031)
// and the 403 of a team token.
export async function importBundle({
  client,
  writer,
  bundle,
  source,
  commit,
}: {
  client: Pick<Client, "bundles">;
  writer: Pick<BundleWriter, "write">;
  bundle: string;
  source: ImportSource;
  commit: string;
}): Promise<ImportResult> {
  const found = (await client.bundles.list()).find((b) => b.name === bundle);
  if (!found) throw new Error(`no bundle has the name ${bundle}: the import creates no bundle. Create it in the web app at /bundles`);
  const current = found.current ? await client.bundles.version(bundle, found.current.number) : null;
  if (current && sameFiles(current.files, source.files)) return { result: "equal", number: current.number };
  try {
    const version = await writer.write(bundle, { base: current?.number ?? null, note: importNote(source, commit), files: source.files });
    return { result: "written", number: version.number };
  } catch (err) {
    if (err instanceof ApiRequestError && err.status === 409) throw new Error(`another write of bundle ${bundle} came after the read (${err.message}): run the import again`);
    throw err;
  }
}

async function main(): Promise<void> {
  const baseUrl = process.env.WATCHTOWER_API_URL || "http://localhost:8100";
  const options = { baseUrl, token: process.env.WATCHTOWER_TOKEN || undefined };
  const client = createClient(options);
  const bundle = process.env.BUNDLE || SEED_BUNDLE;
  // make gives BUNDLE_ROOT, the top of the checkout. Without it, the top of the git checkout of the command.
  const top = process.env.BUNDLE_ROOT || checkoutTop(process.cwd());
  // The read is before each call of the api: a bad directory fails with no write.
  const source = readImportSource(top, process.env.BUNDLE_DIR);
  const commit = checkoutCommit(top);
  try {
    await client.health();
  } catch (err) {
    throw new Error(`the api at ${baseUrl} did not answer: ${(err as Error).message}. Start the stack with make up`);
  }
  const result = await importBundle({ client, writer: createBundleWriter(options), bundle, source, commit });
  console.log(importLine(bundle, result, source, commit));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((err: unknown) => {
    const issues = err instanceof ApiRequestError ? (err.body?.issues ?? []).map((i) => `\n  ${i.path}: ${i.message}`).join("") : "";
    console.error(`bundle:import: ${err instanceof Error ? err.message : String(err)}${issues}`);
    process.exit(1);
  });
}
