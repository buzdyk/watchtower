import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { BundleFile } from "@watchtower/contract";

// The starter bundle (ADR 0034): the least files that the scoping, dev, handoff and answer runs of a team need, as
// plain files of the repo. Each file is at its path in a bundle.

// The directory of the starter bundle, from the top of the checkout.
export const STARTER_DIR = "bundles/starter";

// The file at the path of a bundle. executable is the user execute bit of the file.
export const readBundleFile = (file: string, path: string): BundleFile => ({
  path,
  content: readFileSync(file, "utf8"),
  executable: (statSync(file).mode & 0o100) !== 0,
});

// The files of the tree at root, sorted by path: each file at its path from root. An error of the file system when
// root is not a directory.
export function readBundleDir(root: string): BundleFile[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const file = join(entry.parentPath, entry.name);
      // A path of a bundle has "/" between its segments on each platform.
      return readBundleFile(file, file.slice(root.length + 1).replaceAll("\\", "/"));
    })
    .sort((a, b) => (a.path < b.path ? -1 : 1));
}

// The files of the tree at <top>/bundles/starter/, sorted by path. An error that names the path when the directory
// does not exist.
export function readStarterBundle(top: string): BundleFile[] {
  const root = join(top, STARTER_DIR);
  try {
    return readBundleDir(root);
  } catch (err) {
    throw new Error(`${root} is not a directory: the starter bundle is missing (${(err as NodeJS.ErrnoException).code ?? (err as Error).message})`);
  }
}
