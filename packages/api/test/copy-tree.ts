import { copyFileSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

// Copies the tree at `from` to `to`, one copyFileSync for each file. Not cpSync with recursive: on the bind-mounted
// /workspace (virtiofs), it leaves an empty write-only file, fails with EACCES, and the remove of the tree then fails
// with ENOTEMPTY (WT-1153).
export function copyTree(from: string, to: string): void {
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = join(from, entry.name);
    const target = join(to, entry.name);
    if (entry.isDirectory()) copyTree(source, target);
    else copyFileSync(source, target);
  }
}

// Removes the tree at `dir`. Node retries the remove on ENOTEMPTY and EBUSY, which /workspace gives.
export const removeTree = (dir: string): void => rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
