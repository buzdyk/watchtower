import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// The DIGEST of the runner package of this code: the file at the root of the package, which scripts/runner-package
// writes. This module is packages/runner/src/package-digest.ts of the package.
export const PACKAGE_DIGEST_FILE = fileURLToPath(new URL("../../../DIGEST", import.meta.url));

// The DIGEST of the runner package of this code (PACKAGE_DIGEST_FILE). Null when the file does not exist or is not 64
// lowercase hex characters: a checkout, such as the checkout of WT, has no DIGEST.
export function readPackageDigest(path = PACKAGE_DIGEST_FILE): string | null {
  try {
    const digest = readFileSync(path, "utf8").trim();
    return /^[0-9a-f]{64}$/.test(digest) ? digest : null;
  } catch {
    return null;
  }
}
