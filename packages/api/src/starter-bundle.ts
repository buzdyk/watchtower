import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { BundleFile } from "@watchtower/contract";

// The starter bundle: the least files that the scoping, dev, handoff and answer runs of a team need, as plain files of
// the repo. Each file is at its path in a bundle. ADR 0034 says what a bundle is. It does not name the starter bundle.

// The directory of the starter bundle, from the top of the checkout.
export const STARTER_DIR = "bundles/starter";

// The files of the tree at <top>/bundles/starter/, sorted by path. executable is the user execute bit of the file. An
// error that names the path when the directory does not exist.
export function readStarterBundle(top: string): BundleFile[] {
  const root = join(top, STARTER_DIR);
  let entries;
  try {
    entries = readdirSync(root, { recursive: true, withFileTypes: true });
  } catch (err) {
    throw new Error(`${root} is not a directory: the starter bundle is missing (${(err as NodeJS.ErrnoException).code ?? (err as Error).message})`);
  }
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const file = join(entry.parentPath, entry.name);
      // A path of a bundle has "/" between its segments on each platform.
      const path = file.slice(root.length + 1).replaceAll("\\", "/");
      return { path, content: readFileSync(file, "utf8"), executable: (statSync(file).mode & 0o100) !== 0 };
    })
    .sort((a, b) => (a.path < b.path ? -1 : 1));
}
