import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { BundleFile } from "@watchtower/contract";

// The starter bundle: the least files that the scoping, dev, handoff and answer runs of a team need, as plain files of
// the repo. Each file is at its path in a bundle. ADR 0034 says what a bundle is.

// The directory of the starter bundle, from the top of the checkout.
export const STARTER_DIR = "bundles/starter";

// The file at the path of a bundle. executable is the user execute bit of the file.
export const readBundleFile = (file: string, path: string): BundleFile => ({
  path,
  content: readFileSync(file, "utf8"),
  executable: (statSync(file).mode & 0o100) !== 0,
});

// True when the error of a read says that no file or directory is at path. False for an error of a file under path,
// and for each other error at path, for example EACCES.
export function isMissing(err: unknown, path: string): boolean {
  const { code, path: at } = err as NodeJS.ErrnoException;
  return at === path && (code === "ENOENT" || code === "ENOTDIR");
}

// The files of the tree at root, sorted by path: each file at its path from root. An error of the file system when
// root is not a directory (isMissing) or a read fails.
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
// does not exist. An error of the read of a file keeps its own path.
export function readStarterBundle(top: string): BundleFile[] {
  const root = join(top, STARTER_DIR);
  try {
    return readBundleDir(root);
  } catch (err) {
    if (!isMissing(err, root)) throw err;
    throw new Error(`${root} is not a directory: the starter bundle is missing (${(err as NodeJS.ErrnoException).code})`);
  }
}
