import { execFileSync } from "node:child_process";
import { isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ApiRequestError, type BundleFile, type BundleWriter, type Client, createBundleWriter, createClient } from "@watchtower/contract";
import { checkoutTop, SEED_BUNDLE } from "./bundle-seed.ts";
import { isMissing, readBundleDir, readBundleFile, STARTER_DIR } from "./starter-bundle.ts";

// The bundle:import command (ADR 0034, Edit): a person writes the files of a directory of the checkout as a new
// version of a named bundle, through the api with WATCHTOWER_TOKEN. The directory is the starter bundle unless
// BUNDLE_DIR names another one. The store stays the source of the runs: the command writes only when a person runs
// it, and no run, merge or make up runs it. It replaces a version in use only with FORCE=1.

// The files of the checkout that each import adds (ADR 0034, Git: the bundle has a copy): CI and the hook run them
// from git.
export const CHECKOUT_FILE = "scripts/prose-lint";
export const CHECKOUT_DIR = "scripts/prose-lint.d";

// The files of an import, and the directory that they are from as the note and the printed line name it.
export type ImportSource = { from: string; files: BundleFile[] };

// The directory of an import: BUNDLE_DIR from the top of the checkout, and the starter bundle when it is undefined or
// empty.
const importRoot = (top: string, dir: string | undefined) => resolve(top, dir || STARTER_DIR);
// The path of root from the top of the checkout. Null when root is the top or is outside the checkout.
function insideCheckout(top: string, root: string): string | null {
  const inside = relative(top, root);
  return inside && !inside.startsWith("..") && !isAbsolute(inside) ? inside : null;
}

// The files of an import: the files of the directory at their paths in a bundle, plus scripts/prose-lint and
// scripts/prose-lint.d/ of the checkout. A file of the directory wins over the file of the checkout at its path. An
// error that names the directory when it does not exist or has no file, and one that names the checkout when it has
// no scripts/prose-lint or no scripts/prose-lint.d/. Each other error of a read keeps its own path.
export function readImportSource(top: string, dir: string | undefined): ImportSource {
  const root = importRoot(top, dir);
  let files: BundleFile[];
  try {
    files = readBundleDir(root);
  } catch (err) {
    if (!isMissing(err, root)) throw err;
    throw new Error(`${root} is not a directory (${(err as NodeJS.ErrnoException).code})`);
  }
  if (!files.length) throw new Error(`${root} has no file`);
  const [file, rules] = [join(top, CHECKOUT_FILE), join(top, CHECKOUT_DIR)];
  let copies: BundleFile[];
  try {
    copies = [readBundleFile(file, CHECKOUT_FILE), ...readBundleDir(rules).map((f) => ({ ...f, path: `${CHECKOUT_DIR}/${f.path}` }))];
  } catch (err) {
    if (!isMissing(err, file) && !isMissing(err, rules)) throw err;
    throw new Error(`the checkout at ${top} has no ${CHECKOUT_FILE} with ${CHECKOUT_DIR}/ (${(err as NodeJS.ErrnoException).code})`);
  }
  const paths = new Set(files.map((f) => f.path));
  const inside = insideCheckout(top, root);
  return {
    from: inside ? `${inside}/` : root,
    files: [...files, ...copies.filter((f) => !paths.has(f.path))].sort((a, b) => (a.path < b.path ? -1 : 1)),
  };
}

const git = (top: string, args: string[]) => execFileSync("git", args, { cwd: top }).toString();

// The short hash of the commit of the checkout. An error when top is not in a git checkout.
export const checkoutCommit = (top: string) => git(top, ["rev-parse", "--short", "HEAD"]).trim();

// True when the files of an import can differ from the commit of the checkout: git status prints a line for the
// directory, scripts/prose-lint or scripts/prose-lint.d/ (a change, a file that git does not track or ignores), or the
// directory is outside the checkout. status gets the paths and gives the output of git status --porcelain.
export function checkoutDirty(
  top: string,
  dir: string | undefined,
  status = (paths: string[]) => git(top, ["status", "--porcelain", "--ignored", "--", ...paths]),
): boolean {
  const root = importRoot(top, dir);
  const inside = root === top ? "." : insideCheckout(top, root);
  return inside === null || status([inside, CHECKOUT_FILE, CHECKOUT_DIR]).trim() !== "";
}

// The count of the files that next adds to current, changes and removes. A changed file has another content or
// another executable flag. The order of the files does not count.
export type FileChanges = { added: number; changed: number; removed: number };
export function fileChanges(current: BundleFile[], next: BundleFile[]): FileChanges {
  const old = new Map(current.map((f) => [f.path, f]));
  const kept = next.filter((f) => old.has(f.path));
  return {
    added: next.length - kept.length,
    changed: kept.filter((f) => old.get(f.path)!.content !== f.content || old.get(f.path)!.executable !== f.executable).length,
    removed: old.size - kept.length,
  };
}

// written: the new version with this number. equal: the files are equal to the files of the current version, which
// has this number, and the import wrote no version. refused: the files differ from the files of the current version,
// which has this number, and the import wrote no version because it had no force.
export type ImportResult = { result: "written"; number: number } | { result: "equal"; number: number } | ({ result: "refused"; number: number } & FileChanges);

// True only for FORCE=1: each other value, also "true", does not replace a version in use.
export const forceOf = (value: string | undefined) => value === "1";

// The commit of an import as the note and the printed line name it. dirty: checkoutDirty.
const commitOf = (commit: string, dirty: boolean) => `commit ${commit}${dirty ? ", with changes that are not in the commit" : ""}`;

// The note of the version of an import.
export const importNote = (source: ImportSource, commit: string, dirty: boolean) => `Import from ${source.from} at ${commitOf(commit, dirty)}`;

// The line that bundle:import prints for the result. api is the URL of the api of the import.
export function importLine({
  bundle,
  result,
  source,
  commit,
  dirty,
  api,
}: {
  bundle: string;
  result: ImportResult;
  source: ImportSource;
  commit: string;
  dirty: boolean;
  api: string;
}): string {
  const version = `bundle: ${bundle} version ${result.number}`;
  if (result.result === "written") return `${version} from ${source.from} at ${commitOf(commit, dirty)}, on the api at ${api}`;
  if (result.result === "equal") return `${version} on the api at ${api} has the files of ${source.from}, no new version`;
  const { added, changed, removed } = result;
  return (
    `${version} on the api at ${api} is the version in use. The files of ${source.from} differ from it: ` +
    `${added} added, ${changed} changed, ${removed} removed. The import wrote no version. To write a new version in its place, run the import again with FORCE=1`
  );
}

// The line that bundle:import prints for an error, with each issue of the api on its own line.
export function importError(err: unknown): string {
  const issues = err instanceof ApiRequestError ? (err.body?.issues ?? []).map((i) => `\n  ${i.path}: ${i.message}`).join("") : "";
  return `bundle:import: ${err instanceof Error ? err.message : String(err)}${issues}`;
}

// Writes the source as a new version of the bundle, with base the current version. Equal files write no version. A
// bundle with no version gets version 1. Files that differ from the current version need force: without it, the
// result is refused, with no write. An error that names the bundle when no bundle has the name, and one that says to
// run it again on a 409. Each other error of the api goes to the caller.
export async function importBundle({
  client,
  writer,
  bundle,
  source,
  commit,
  dirty,
  force,
}: {
  client: Pick<Client, "bundles">;
  writer: Pick<BundleWriter, "write">;
  bundle: string;
  source: ImportSource;
  commit: string;
  dirty: boolean;
  force: boolean;
}): Promise<ImportResult> {
  const found = (await client.bundles.list()).find((b) => b.name === bundle);
  if (!found) throw new Error(`no bundle has the name ${bundle}: the import creates no bundle. Create it in the web app at /bundles`);
  const current = found.current ? await client.bundles.version(bundle, found.current.number) : null;
  if (current) {
    const changes = fileChanges(current.files, source.files);
    if (!changes.added && !changes.changed && !changes.removed) return { result: "equal", number: current.number };
    if (!force) return { result: "refused", number: current.number, ...changes };
  }
  try {
    const version = await writer.write(bundle, { base: current?.number ?? null, note: importNote(source, commit, dirty), files: source.files });
    return { result: "written", number: version.number };
  } catch (err) {
    if (err instanceof ApiRequestError && err.status === 409) throw new Error(`another write of bundle ${bundle} came after the read (${err.message}): run the import again`);
    throw err;
  }
}

async function main(): Promise<void> {
  const api = process.env.WATCHTOWER_API_URL || "http://localhost:8100";
  const options = { baseUrl: api, token: process.env.WATCHTOWER_TOKEN || undefined };
  const client = createClient(options);
  const bundle = process.env.BUNDLE || SEED_BUNDLE;
  // make gives BUNDLE_ROOT, the top of the checkout. Without it, the top of the git checkout of the command.
  const top = process.env.BUNDLE_ROOT || checkoutTop(process.cwd());
  // The read is before each call of the api: a bad directory fails with no write.
  const source = readImportSource(top, process.env.BUNDLE_DIR);
  const commit = checkoutCommit(top);
  const dirty = checkoutDirty(top, process.env.BUNDLE_DIR);
  try {
    await client.health();
  } catch (err) {
    throw new Error(`the api at ${api} did not answer: ${(err as Error).message}. Start the stack with make up`);
  }
  const force = forceOf(process.env.FORCE);
  const result = await importBundle({ client, writer: createBundleWriter(options), bundle, source, commit, dirty, force });
  const line = importLine({ bundle, result, source, commit, dirty, api });
  if (result.result !== "refused") return console.log(line);
  console.error(line);
  process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((err: unknown) => {
    console.error(importError(err));
    process.exit(1);
  });
}
